export const ASK_BEFORE_HANDOFF = 'Claro, antes de transferirte, cuéntame qué necesitas. Si puedo ayudarte directamente, lo haré; si no, te comunicaré con un asesor.';

const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[¿?¡!.,;:]/g, ' ').replace(/\s+/g,' ').trim();

// A generic request is not yet a description of an issue. An explicit
// insistence/refusal of automation is never made to pass a second gate.
export function humanRequestKind(message: string): 'generic'|'insist'|'none' {
  const text=normalize(message);
  if (/\b(?:no quiero (?:hablar con )?(?:la |una |un )?(?:ia|bot|robot|asistente)|solo quiero hablar con (?:un |una )?(?:asesor|asesora|humano|persona)|prefiero (?:hablar con )?(?:un |una )?(?:asesor|asesora|humano|persona)|(?:transfiereme|pasame) (?:ya|directamente)|(?:asesor|asesora) por favor ya)\b/.test(text)) return 'insist';
  if (/^(?:hola |buenas |buenos dias |por favor )?(?:(?:quiero|quisiera|necesito|deseo|puedo|podria|me gustaria) )?(?:(?:hablar|comunicarme|contactar) con |(?:pasame|transfiereme|comuniqueme) (?:con |a )?)?(?:un |una |el |la )?(?:asesor|asesora|agente|humano|persona real|atencion humana)(?: por favor| gracias)?$/.test(text)) return 'generic';
  return 'none';
}

export function simpleTrackingQuestion(message: string): boolean {
  const text=normalize(message);
  // Don't treat complaints, alternate orders, or a request for a person
  // as a routine tracking inquiry.
  if (/\b(?:otro|otra|distinto|diferente|no|nunca|reclamo|queja|problema|perdido|devuelto|equivocado|cambi\w*|devol\w*|asesor|asesora|humano|cancel\w*|urgente|demora|retraso|ayer|hace|tambien|ademas|pero|pagu\w*|pago|valor|precio)\b/.test(text) || /\d|@|https?:/.test(text)) return false;
  return /\b(?:rastre\w*|seguimiento|guia|transportadora)\b/.test(text) || /\b(?:donde esta|estado de|ya enviaron|ya despacharon) (?:mi |el )?pedido\b/.test(text);
}

// The DB result is used solely to choose an order reference; the live order
// provider must separately confirm reference + the actual WhatsApp number.
export function uniqueRecentOrder(rows: Array<{payload?:unknown}>): string | null {
  if (!rows.length || rows.length >= 20) return null;
  const refs = rows.map(row=>{
    const payload=row.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
    const raw=(payload as Record<string,unknown>).order_number;
    return typeof raw==='string'||typeof raw==='number' ? String(raw).trim().replace(/^#/,'').toLowerCase() : '';
  });
  if (refs.some(ref=>!ref || !/^[a-z0-9_-]{1,60}$/.test(ref))) return null;
  return new Set(refs).size===1 ? refs[0] : null;
}
