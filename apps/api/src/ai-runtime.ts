export function responseModel(vision = false): string {
  const configured = [vision ? process.env.OPENAI_VISION_MODEL : undefined, process.env.OPENAI_MODEL];
  return configured.map(value => value?.trim()).find(value =>
    value && !/^gpt-5-mini(?:-|$)/i.test(value)
  ) || 'gpt-5.4-mini';
}

// Only the SDK request can retry. Never replay a tool, webhook or Meta send.
export const responseOptions = { maxRetries: 1, timeout: 30000 };
export const unavailable = 'No pude completar tu consulta en este momento. Por favor, vuelve a intentarlo en unos minutos.';

export function failureStatus(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : 'unavailable';
}
