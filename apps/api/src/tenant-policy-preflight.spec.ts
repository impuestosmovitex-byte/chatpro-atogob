import {getTenantPolicySections,shouldReviewTenantPolicy,validateTenantPolicyDecision} from './tenant-policy-preflight';
describe('tenant policy preflight',()=>{
  const a=getTenantPolicySections({aiInstructions:'Atiende según reglas propias.',settings:{commercial_flow:{shipping_instructions:'Contraentrega solo se ofrece en Ciudad A. Fuera de Ciudad A no disponible.',payment_instructions:'Aceptamos tarjeta y transferencia.'}}});
  const b=getTenantPolicySections({settings:{commercial_flow:{shipping_instructions:'Contraentrega disponible en todo el país.',payment_instructions:'Aceptamos efectivo.'}}});
  const answer=(quote:string,source_key='commercial_flow.shipping_instructions')=>JSON.stringify({decision:'answer',reply:'Respuesta según política.',evidence:[{quote,source_key}]});
  it('loads configured sections without depending on company or area',()=>{expect(a['commercial_flow.payment_instructions']).toContain('tarjeta');expect(b['commercial_flow.shipping_instructions']).toContain('todo el país');});
  it('reviews a short city answer before an unnecessary handoff',()=>expect(shouldReviewTenantPolicy('Pereira','Confirmar disponibilidad de contraentrega en Pereira')).toBe(true));
  it('honours a real request for an advisor',()=>expect(shouldReviewTenantPolicy('Quiero hablar con un asesor por el pago','Pago')).toBe(false));
  it('validates evidence against the same tenant only',()=>{expect(validateTenantPolicyDecision(answer('Contraentrega solo se ofrece en Ciudad A.'),a)).not.toBeNull();expect(validateTenantPolicyDecision(answer('Contraentrega solo se ofrece en Ciudad A.'),b)).toBeNull();expect(validateTenantPolicyDecision(answer('Contraentrega disponible en todo el país.'),b)).not.toBeNull();});
  it('does not invent missing information or accept ungrounded replies',()=>{expect(validateTenantPolicyDecision(answer('No existe esta política'),a)).toBeNull();expect(validateTenantPolicyDecision('{"decision":"handoff","reply":"","evidence":[]}',a)).toBeNull();});
});
