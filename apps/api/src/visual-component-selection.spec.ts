import {
  chooseVisualComponent,
  chooseVisualItems,
  describedVisualComponents,
} from './visual-component-selection';
import { ChatAgentService } from './chat-agent.service';

describe('Visual product components — tenant-neutral', () => {
  const parts = ['Conjunto de blusa y falda con abertura lateral'];

  it('uses customer preference expressed BEFORE an image instead of asking for the whole set', () => {
    expect(chooseVisualComponent({
      description: 'Captura de catálogo con conjunto de blusa y falda',
      parts,
      customerTexts: [
        'Me interesa la falda con abertura lateral',
        'No entiendo las tallas. Mi cintura mide 74',
      ],
    })).toEqual({ part: 'falda', whole: false });
  });

  it('respects customer preference AFTER an initial clarification', () => {
    expect(chooseVisualComponent({
      description: 'Conjunto falda + blusa',
      parts,
      customerTexts: ['Solo la falda'],
    })).toEqual({ part: 'falda', whole: false });
    expect(chooseVisualComponent({
      description: 'Conjunto falda + blusa',
      parts,
      customerTexts: ['Solamente la blusa'],
    })).toEqual({ part: 'blusa', whole: false });
  });

  it('allows a more recent correction to switch from a part to the full set', () => {
    expect(chooseVisualComponent({
      description: 'Conjunto falda + blusa',
      parts,
      customerTexts: ['Solo la falda', 'Mejor todo el conjunto'],
    })).toEqual({ part: null, whole: true });
  });

  it('asks when the customer has not identified any individual piece', () => {
    expect(chooseVisualComponent({
      description: 'Conjunto falda + blusa',
      parts,
      customerTexts: ['¿Cuánto vale?', 'Mira la foto'],
    })).toEqual({ part: null, whole: false });
  });

  it('works for another merchant that sells furniture, without merchant-specific code', () => {
    expect(describedVisualComponents(
      'Juego de comedor: mesa y silla', ['Mesa', 'Silla'],
    )).toEqual(expect.arrayContaining(['mesa', 'silla']));
    expect(chooseVisualComponent({
      description: 'Juego de comedor mesa y silla',
      parts: ['Mesa', 'Silla'],
      customerTexts: ['Quiero solo la silla'],
    })).toEqual({ part: 'silla', whole: false });
  });

  it('filters only the chosen component when the photo identifies separate pieces', () => {
    const items = [
      { category: 'blusa', id: 'a' },
      { category: 'falda', id: 'b' },
    ];
    expect(chooseVisualItems(
      items, 'falda', (x) => x.category,
    )).toEqual([{ category: 'falda', id: 'b' }]);
    expect(chooseVisualItems(
      items, null, (x) => x.category,
    )).toHaveLength(2);
  });

  it('does not create new products or product prices from a generic selection', () => {
    const part = chooseVisualComponent({
      description: 'Conjunto de falda y blusa',
      parts: ['Conjunto de falda y blusa'],
      customerTexts: ['Solo la falda'],
    });
    expect(part.part).toBe('falda');
    expect(Object.keys(part)).toEqual(['part', 'whole']);
    // Availability and price must come from the active company's catalog,
    // never from these generic language selectors.
  });

  it('does not select a catalog SKU during image matching preview', async () => {
    const agent = Object.create(ChatAgentService.prototype) as any;
    const selected = jest.fn();
    agent.selectProductByName = selected;
    agent.searchProducts = jest.fn(async () => ({
      products: [{
        id: 'product-1',
        title: 'Falda con abertura lateral',
        url: 'https://shop.invalid/products/falda',
        image_urls: [],
        price_from_cop: '0',
      }],
    }));
    agent.normalizeText = (text: string) =>
      text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const match = await agent.matchIncomingVisualReference(
      { id: 'tenant-other', name: 'Another shop' },
      { id: 'session-1', companyId: 'tenant-other', context: {} },
      {
        imageDataUrl: '',
        customerText: 'Solo la falda',
        summary: 'falda con abertura lateral',
        productName: 'Falda con abertura lateral',
        reference: '',
        visiblePrice: '',
        visibleText: '',
        category: 'falda',
        colors: [],
        searchTerms: ['falda con abertura lateral'],
        previewOnly: true,
      },
    );
    expect(match.matchType).toBe('exact');
    expect(selected).not.toHaveBeenCalled();
  });
});
