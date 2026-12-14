import { describeAdvisorWhatsappSendFailure } from './whatsapp-send-error.util';

describe('WhatsApp: show real failed sends without leaking provider data', () => {
  it('maps a generic Meta 131000 rejection without disclosing the raw payload', () => {
    const error = new Error('Meta no aceptó el mensaje: {"error":{"message":"(#131000) Something went wrong","code":131000,"fbtrace_id":"AFtQTdHVa6r_zwyw4wxRMTP"}}');
    const result = describeAdvisorWhatsappSendFailure(error);
    expect(result?.code).toBe('131000');
    expect(result?.httpStatus).toBe(502);
    expect(result?.message).toContain('No se envió');
    expect(result?.message).not.toContain('fbtrace_id');
    expect(result?.traceId).toBe('AFtQTdHVa6r_zwyw4wxRMTP');
  });

  it.each(['131047', '131049', '131026'])('explains provider code %s', code => {
    const result = describeAdvisorWhatsappSendFailure(new Error(
      'Meta no aceptó el mensaje: {"error":{"message":"(#' + code + ') Failed"}}',
    ));
    expect(result?.code).toBe(code);
    expect(result?.httpStatus).toBe(422);
    expect(result?.message).toContain(code);
  });

  it('does not mislabel local or permission errors as Meta failures', () => {
    expect(describeAdvisorWhatsappSendFailure(new Error('Sesión requerida.'))).toBeNull();
  });

  it('does not reveal unknown provider errors in the UI', () => {
    const result = describeAdvisorWhatsappSendFailure(new Error(
      'Meta no aceptó el mensaje: a private diagnostic and a phone +573001234567',
    ));
    expect(result?.message).not.toContain('private');
    expect(result?.message).not.toContain('573001234567');
  });
});
