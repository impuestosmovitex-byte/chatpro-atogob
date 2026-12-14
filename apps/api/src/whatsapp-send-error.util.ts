/** Translate only confirmed Meta/WhatsApp rejections into safe advisor-facing errors.
 * Do not expose the provider's raw JSON, phone numbers or credentials. */
export function describeAdvisorWhatsappSendFailure(error: unknown): {
  code: string | null;
  traceId: string | null;
  message: string;
  httpStatus: 422 | 502;
} | null {
  const raw = error instanceof Error ? error.message : '';
  if (!raw.startsWith('Meta no aceptó el mensaje:')) return null;

  const code = raw.match(/\(#(\d{5,6})\)/)?.[1] ??
    raw.match(/"code"\s*:\s*(\d{5,6})/)?.[1] ?? null;
  const traceId = raw.match(/"fbtrace_id"\s*:\s*"([A-Za-z0-9_-]{5,100})"/)?.[1] ?? null;

  const messages: Record<string, string> = {
    '131000': 'Meta rechazó el envío por un error de WhatsApp (131000). No se envió el mensaje. Comprueba el chat antes de reintentar.',
    '131047': 'Meta considera cerrada la ventana de 24 horas (131047). No se envió el mensaje. Verifica la última respuesta del cliente o utiliza una plantilla aprobada.',
    '131049': 'Meta restringió la entrega de este mensaje (131049). No se entregó. No lo reenvíes repetidamente; utiliza otra vía autorizada.',
    '131026': 'Meta no pudo entregar el mensaje al destinatario (131026). Verifica el número y considera otro canal autorizado.',
  };
  return {
    code,
    traceId,
    message: (code && messages[code]) || 'Meta rechazó el mensaje. No se envió. Revisa el estado de WhatsApp antes de reintentar.',
    httpStatus: code === '131000' || !code ? 502 : 422,
  };
}
