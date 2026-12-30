import { isActualPaymentEvidence } from './payment-image-evidence';

describe('payment image evidence', () => {
  const base = { imageType: 'mixed', hasPaymentIntent: true, confidence: 'high' };
  it('does not confuse a product screenshot asking how much to pay with a receipt', () => {
    expect(isActualPaymentEvidence({ ...base, hasPaymentEvidence: false })).toBe(false);
  });
  it('fails closed if the evidence field is missing', () => {
    expect(isActualPaymentEvidence(base)).toBe(false);
  });
  it('continues actual payment proof, including mixed product and receipt requests', () => {
    expect(isActualPaymentEvidence({ ...base, hasPaymentEvidence: true })).toBe(true);
    expect(isActualPaymentEvidence({ ...base, imageType: 'payment_proof', hasPaymentEvidence: true })).toBe(true);
  });
  it('does not register low confidence or non-receipt images as evidence', () => {
    expect(isActualPaymentEvidence({ ...base, confidence: 'low', hasPaymentEvidence: true })).toBe(false);
    expect(isActualPaymentEvidence({ ...base, imageType: 'product', hasPaymentEvidence: true })).toBe(false);
  });
});
