import { temporaryHandoffActive } from './temporary-handoff-notice';
import { ChatAgentService } from './chat-agent.service';

describe('Company-scoped temporary handoff copy', () => {
  it('uses the selected tenant timezone and expires at its local month end', () => {
    expect(temporaryHandoffActive(
      '2026-12-31', 'America/Bogota',
      new Date('2027-01-01T04:59:00Z'),
    )).toBe(true);
    expect(temporaryHandoffActive(
      '2026-12-31', 'America/Bogota',
      new Date('2027-01-01T05:01:00Z'),
    )).toBe(false);
  });

  it('rejects invalid dates and timezones instead of applying a global override', () => {
    expect(temporaryHandoffActive('', 'America/Bogota')).toBe(false);
    expect(temporaryHandoffActive('2026-02-30', 'America/Bogota')).toBe(false);
    expect(temporaryHandoffActive('2026-12-31', 'Bad/Timezone')).toBe(false);
  });

  it('shows only the tenant notice while the chat is pending', () => {
    const agent = Object.create(ChatAgentService.prototype) as any;
    const session = {
      attentionStatus: 'waiting',
      context: {
        handoff: {
          status: 'waiting_outside_hours',
          support_hours_label: 'lunes a sábado de 9 a 18',
          temporary_customer_message: 'Estamos buscando un asesor disponible.',
          temporary_handoff_until: '2099-12-31',
          temporary_handoff_timezone: 'America/Bogota',
        },
      },
    } as any;
    expect(agent.humanAttentionMessage(session))
      .toBe('Estamos buscando un asesor disponible.');
    expect(agent.humanAttentionMessage({
      ...session, attentionStatus: 'human', assignedToName: 'Daniela',
    })).toBe('Te voy a comunicar con Daniela, uno de nuestros asesores.');
  });

  it('does not suppress an unrelated company\'s configured public hours', () => {
    const agent = Object.create(ChatAgentService.prototype) as any;
    const session = {
      attentionStatus: 'waiting',
      context: {
        handoff: {
          status: 'waiting_outside_hours',
          support_hours_label: 'lunes de 10 a 16',
        },
      },
    } as any;
    expect(agent.humanAttentionMessage(session))
      .toContain('Nuestro horario de asesores es lunes de 10 a 16.');
  });
});
