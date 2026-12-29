import { shouldCloseExplicitly } from './explicit-conversation-closure';
describe('explicit customer closure',()=>{
  const menu={stage:'main',attentionStatus:'ai',context:{}};
  it.each(['No muchas gracias no es toy interesado','No, muchas gracias, no estoy interesado','No me interesa','No estoy interesada, gracias','Ya no necesito ayuda','No gracias'])('closes %s',text=>expect(shouldCloseExplicitly('atogob',menu,text)).toBe(true));
  it.each(['No me interesa ese vestido','No gracias, quiero la falda','No estoy interesado en ese color','No tengo interés, pero ¿dónde está mi pedido?','No necesito ayuda con el pago','Gracias','No','Quiero cambiar mi pedido','No me interesa el combo, quiero la blusa','No quiero nada de ese producto'])('preserves %s',text=>expect(shouldCloseExplicitly('atogob',menu,text)).toBe(false));
  it('does not end active sales when the customer only declines an extra',()=>expect(shouldCloseExplicitly('atogob',{...menu,stage:'sales'},'No gracias')).toBe(false));
  it('never closes human, waiting or assigned sessions',()=>{
    for(const attentionStatus of ['waiting','human','closed']) expect(shouldCloseExplicitly('atogob',{...menu,attentionStatus},'No estoy interesado')).toBe(false);
    expect(shouldCloseExplicitly('atogob',{...menu,assignedToUserId:'a'},'No estoy interesado')).toBe(false);
  });
  it('preserves unresolved service flow and handoffs',()=>{
    expect(shouldCloseExplicitly('atogob',{...menu,context:{customer_service_flow:{type:'order_lookup'}}},'No necesito ayuda')).toBe(false);
    expect(shouldCloseExplicitly('atogob',{...menu,context:{handoff:{status:'waiting_no_advisor'}}},'No estoy interesado')).toBe(false);
  });
  it('is scoped to ATOGOB',()=>expect(shouldCloseExplicitly('maogo',menu,'No estoy interesado')).toBe(false));
});
