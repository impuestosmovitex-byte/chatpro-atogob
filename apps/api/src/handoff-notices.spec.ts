import {
  DEFAULT_HANDOFF_NOTICES,
  formatHandoffNotice,
  readHandoffNotices,
} from './handoff-notices';
import { ChatAgentService } from './chat-agent.service';

describe('Company-configurable handoff notices', () => {
  const companyA = {
    assigned: 'Conectado con {asesor}.',
    busy: 'Buscamos un asesor disponible.',
    outsideHours: 'Estamos descansando. Atención: {horario}.',
    noArea: 'Nuestro equipo revisará tu mensaje.',
  };

  it('uses the real configured hours only for a closed business', () => {
    expect(formatHandoffNotice({
      kind: 'outsideHours', templates: companyA,
      hours: 'lunes a viernes, de 10:00 a. m. a 8:00 p. m.',
    })).toBe(
      'Estamos descansando. Atención: lunes a viernes, de 10:00 a. m. a 8:00 p. m..',
    );
  });

  it('does not expose hours for busy or assigned advisors', () => {
    expect(formatHandoffNotice({
      kind: 'busy', templates: companyA, hours: 'lunes de 9 a 18',
    })).toBe('Buscamos un asesor disponible.');
    expect(formatHandoffNotice({
      kind: 'assigned', templates: companyA, advisorName: 'Alex',
      hours: 'lunes de 9 a 18',
    })).toBe('Conectado con Alex.');
  });

  it('never fabricates an unsupported timetable', () => {
    expect(formatHandoffNotice({
      kind: 'outsideHours', templates: companyA, hours: '',
    })).toBe(
      'Nuestro equipo no está disponible en este momento. Tu solicitud quedó pendiente para atención humana.',
    );
  });

  it('keeps independent companies independent and respects defaults', () => {
    const companyB = readHandoffNotices({
      assigned: 'Te contacto con {asesor}.',
      outsideHours: 'Estamos cerrados ahora.',
    });
    expect(formatHandoffNotice({
      kind: 'outsideHours', templates: companyB, hours: 'lunes 10-18',
    })).toBe('Estamos cerrados ahora.');
    expect(companyB.busy).toBe(DEFAULT_HANDOFF_NOTICES.busy);
    expect(formatHandoffNotice({ kind: 'busy', templates: companyA }))
      .not.toBe(formatHandoffNotice({ kind: 'busy', templates: companyB }));
  });

  it('shows configured copy based on real conversation status, never model text', () => {
    const agent = Object.create(ChatAgentService.prototype) as any;
    const session = (attentionStatus: string, status: string, assignedToName = '') => ({
      attentionStatus,
      assignedToName,
      context: {
        handoff: {
          status, messages: companyA,
          support_hours_label: 'lunes 10-18',
        },
      },
    });
    expect(agent.humanAttentionReply(session('waiting','waiting_outside_hours')))
      .toContain('Estamos descansando');
    expect(agent.humanAttentionReply(session('waiting','waiting_no_advisor')))
      .toBe('Buscamos un asesor disponible.');
    expect(agent.humanAttentionReply(session('human','assigned','Alex')))
      .toBe('Conectado con Alex.');
    expect(agent.humanAttentionReply(session('waiting','waiting_no_area')))
      .toBe('Nuestro equipo revisará tu mensaje.');
  });
});
