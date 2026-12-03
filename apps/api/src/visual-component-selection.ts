/**
 * Product-component intent belongs to the MW1 engine, never to a merchant.
 * Component labels are inferred from the visual analysis/catalog and the
 * customer's words. We never assume a set is sold as separate products.
 */
export function normalizeComponentText(value: string): string {
  return value.toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

const commonComponents = [
  'falda', 'blusa', 'pantalon', 'camisa', 'chaqueta',
  'blazer', 'top', 'vestido', 'short', 'bermuda', 'body',
  'zapato', 'bolso', 'collar', 'silla', 'mesa',
  'sofa', 'cojin', 'crema', 'serum', 'shampoo', 'acondicionador',
];

/** Build possible parts from the currently analyzed photo, not store config. */
export function describedVisualComponents(
  description: string,
  parts: string[],
): string[] {
  const source = normalizeComponentText([description, ...parts].join(' '));
  const detected = commonComponents.filter((word) =>
    new RegExp(`\\b${word}s?\\b`).test(source));
  // Dynamic labels allow businesses selling parts outside a fixed taxonomy.
  for (const part of parts) {
    const clean = normalizeComponentText(part);
    if (!clean || clean.split(' ').length > 5 ||
        /\b(conjunto|combo|kit|set|paquete|bundle)\b/.test(clean)) continue;
    if (!detected.includes(clean)) detected.push(clean);
  }
  return detected;
}

export function chooseVisualComponent(input: {
  description: string;
  parts: string[];
  customerTexts: string[];
}): { part: string | null; whole: boolean } {
  const components = describedVisualComponents(input.description, input.parts);
  // Texts are chronological: a newer explicit choice overrides older ones.
  for (const original of [...input.customerTexts].reverse()) {
    const text = normalizeComponentText(original);
    if (!text || /^imagen recibida/.test(text)) continue;
    const fullSet =
      /\b(todo el (?:conjunto|set|kit|combo)|conjunto completo|combo completo|las dos|los dos|ambas prendas|todo junto)\b/.test(text);
    if (fullSet) return { part: null, whole: true };

    const strongChoice =
      /\b(solo|solamente|unicamente|nada mas|quiero|me interesa|necesito|busco|esa|ese|la que|el que|la del|el del)\b/.test(text);
    if (!strongChoice) continue;

    const matching = components.filter((part) =>
      new RegExp(`\\b${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`).test(text));
    if (matching.length === 1) {
      return { part: matching[0], whole: false };
    }
  }
  return { part: null, whole: false };
}

/** Keep only described parts corresponding to the customer's choice. */
export function chooseVisualItems<T>(
  items: T[],
  requestedPart: string | null,
  describe: (item: T) => string,
): T[] {
  if (!requestedPart || items.length <= 1) return items;
  const matches = items.filter((item) =>
    new RegExp(`\\b${requestedPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`)
      .test(normalizeComponentText(describe(item))));
  // If every item has a generic bundle description, don't arbitrarily
  // exclude evidence. The catalog matcher still has to verify the exact SKU.
  return matches.length ? matches : items;
}
