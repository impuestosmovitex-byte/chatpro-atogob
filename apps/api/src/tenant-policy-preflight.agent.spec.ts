import {ChatAgentService} from './chat-agent.service';
describe('company policy priority in shared chat agent',()=>{
  const make=(companyId:string,shipping:string,payment:string)=>{
    const profile={id:companyId,slug:companyId,name:companyId,aiInstructions:'Responde conforme a las reglas de esta empresa.',settings:{commercial_flow:{shipping_instructions:shipping,payment_instructions:payment}}};
    const session={id:'session',companyId,stage:'active',context:{}};
    const create=jest.fn();
    const service=Object.create(ChatAgentService.prototype) as any;
    service.getClient=()=>({responses:{create}});
    service.getModel=()=> 'test-model';
    return {profile,session,service,create};
  };
  const first='Contraentrega solo en Ciudad A. En otras ciudades no disponible.';
  const second='Contraentrega disponible en todo el país.';
  const args=JSON.stringify({reason:'Confirmar disponibilidad de contraentrega en Pereira',summary:'Cliente indicó Pereira'});
  const history=[{authorType:'customer',message:'¿Tienen contra entrega a todo el país?'},{authorType:'ai',message:'¿Para qué ciudad?'},{authorType:'customer',message:'Pereira'}];
  const output=(reply:string,quote:string,payment:string)=>({output_text:JSON.stringify({decision:'answer',reply,evidence:[{source_key:'commercial_flow.shipping_instructions',quote},{source_key:'commercial_flow.payment_instructions',quote:payment}]})});
  it('includes payment and shipping instructions before selecting a commercial area',()=>{
    const x=make('tenant-a',first,'Aceptamos tarjeta y transferencia.');
    const rules=x.service.getCommercialFlowRules(x.profile.settings,'unclassified');
    expect(rules).toContain(first);expect(rules).toContain('Aceptamos tarjeta y transferencia.');
    expect(x.service.classifyConversationCategory(x.session,'¿Tienen contra entrega a todo el país?','other')).toBe('sales');
  });
  it('resolves the same city with opposite policies for two companies without sharing configuration',async()=>{
    const a=make('tenant-a',first,'Aceptamos tarjeta y transferencia.');
    const b=make('tenant-b',second,'Aceptamos efectivo.');
    a.create.mockResolvedValue(output('Para Pereira no tenemos contraentrega. Puedes pagar con tarjeta o transferencia.',first,'Aceptamos tarjeta y transferencia.'));
    b.create.mockResolvedValue(output('Sí, tenemos contraentrega en Pereira. Aceptamos efectivo.',second,'Aceptamos efectivo.'));
    expect(await a.service.reviewTenantPolicyBeforeHandoff(a.profile,a.session,'Pereira',history,args)).toContain('no tenemos');
    expect(await b.service.reviewTenantPolicyBeforeHandoff(b.profile,b.session,'Pereira',history,args)).toContain('Sí, tenemos');
    expect(JSON.parse(a.create.mock.calls[0][0].input).instruction_sections['commercial_flow.shipping_instructions']).toBe(first);
    expect(JSON.parse(b.create.mock.calls[0][0].input).instruction_sections['commercial_flow.shipping_instructions']).toBe(second);
    expect(await a.service.reviewTenantPolicyBeforeHandoff(b.profile,a.session,'Pereira',history,args)).toBeNull();
  });
  it('allows human handoff if required or evidence is missing',async()=>{
    const a=make('tenant-a',first,'Aceptamos tarjeta y transferencia.');
    a.create.mockResolvedValueOnce({output_text:JSON.stringify({decision:'handoff',reply:'',evidence:[]})});
    expect(await a.service.reviewTenantPolicyBeforeHandoff(a.profile,a.session,'Pereira',history,args)).toBeNull();
    a.create.mockResolvedValueOnce(output('Sí, tenemos contraentrega.',second,'Aceptamos tarjeta y transferencia.'));
    expect(await a.service.reviewTenantPolicyBeforeHandoff(a.profile,a.session,'Pereira',history,args)).toBeNull();
    const count=a.create.mock.calls.length;
    expect(await a.service.reviewTenantPolicyBeforeHandoff(a.profile,a.session,'Quiero hablar con un asesor',history,args)).toBeNull();
    expect(a.create).toHaveBeenCalledTimes(count);
  });
});
