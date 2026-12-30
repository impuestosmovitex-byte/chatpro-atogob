/** Payment questions and payment evidence are different intents. */
export function isActualPaymentEvidence(intent: {
  imageType: string;
  hasPaymentIntent: boolean;
  hasPaymentEvidence?: boolean;
  confidence: string;
}): boolean {
  return intent.hasPaymentIntent &&
    intent.hasPaymentEvidence === true &&
    intent.confidence !== 'low' &&
    (intent.imageType === 'payment_proof' || intent.imageType === 'mixed');
}
