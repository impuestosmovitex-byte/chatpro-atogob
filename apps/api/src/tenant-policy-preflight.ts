type PolicyProfile = { aiInstructions?: string; settings?: Record<string, unknown> };
type Evidence = { source_key: string; quote: string };
type Decision = { decision: 'answer' | 'clarify'; reply: string; evidence: Evidence[] };
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : {};
const normalize = (value: string) => value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
export function getTenantPolicySections(profile: PolicyProfile): Record<string,string> {
  const sections: Record<string,string> = {};
  const add=(key:string,value:unknown)=>{if(typeof value==='string' && value.trim())sections[key]=value.trim();};
  add('ai_instructions',profile.aiInstructions);
  const flow=obj(profile.settings?.commercial_flow);
  for(const key of ['sales_instructions','service_instructions','shipping_instructions','payment_instructions','checkout_instructions']) add('commercial_flow.'+key,flow[key]);
  const kb=obj(profile.settings?.knowledge_base);
  for(const key of ['terms_conditions','exchanges_returns','warranties','policies_faq'])add('knowledge_base.'+key,kb[key]);
  return sections;
}
// This gate selects a second policy review, never decides coverage or policy.
// Do not let a model-generated reason mentioning "asesor" count as the
// customer's own request for a human.
export function shouldReviewTenantPolicy(customerMessage:string, reason:string):boolean {
  const customer=normalize(customerMessage);
  if (/\b(?:quiero|necesito|prefiero|puedo|pasame|comunicame|transfiereme|hablar|habla|atender|atienda)\b.{0,65}\b(?:asesor(?:a)?|humano|persona real|agente humano)\b/.test(customer) ||
      /^(?:asesor(?:a)?|humano|persona real|agente humano)[.! ]*$/.test(customer.trim())) return false;
  const topic=normalize(customerMessage+' '+reason);
  return /\b(?:contra\s*entrega|pago|pagos|medio[s]? de pago|credito|envio[s]?|cobertura|entrega|tarifa|transportadora|horario[s]?|sede[s]?|direccion|politica[s]?|garantia[s]?|cambio[s]?|disponibilidad)\b/.test(topic);
}
export function validateTenantPolicyDecision(raw:string,sections:Record<string,string>):Decision|null {
  try {
    const value=JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/i,'')) as Record<string,unknown>;
    if(value.decision!=='answer' && value.decision!=='clarify')return null;
    if(typeof value.reply!=='string'||!value.reply.trim()||value.reply.length>1500||!Array.isArray(value.evidence)||!value.evidence.length)return null;
    if(value.evidence.length>12)return null;
    for(const e of value.evidence){
      if(!e||typeof e.source_key!=='string'||typeof e.quote!=='string'||e.quote.trim().length<8||
         !Object.prototype.hasOwnProperty.call(sections,e.source_key)||!sections[e.source_key].includes(e.quote.trim()))return null;
    }
    return {decision:value.decision,reply:value.reply.trim(),evidence:value.evidence as Evidence[]};
  } catch {return null;}
}
