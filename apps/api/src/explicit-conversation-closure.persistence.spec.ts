import { ConversationMemoryService } from './conversation-memory.service';
describe('confirmed explicit closure',()=>{
  const input={companyId:'company',sessionId:'session',channel:'whatsapp' as const,customerMessage:'No estoy interesado',inboundProviderId:'in',farewellProviderId:'out'};
  function setup(history:any[], status='ai', updated=true){
    const patches:any[]=[]; const filters:any[]=[];
    const db={from:jest.fn((table:string)=>{
      let result:any={data:table==='conversations'?history:{id:'session',attention_status:status,assigned_to_user_id:null,assigned_to_name:null,updated_at:'v1',last_message_at:'m1',pending_count:0},error:null};
      const builder:any={select:jest.fn(()=>builder),eq:jest.fn((...a:any[])=>{filters.push(a);return builder;}),is:jest.fn(()=>builder),order:jest.fn(()=>builder),limit:jest.fn(()=>builder),maybeSingle:jest.fn(()=>builder),update:jest.fn((p:any)=>{patches.push(p);result={data:updated?{id:'session'}:null,error:null};return builder;}),then:(resolve:any,reject:any)=>Promise.resolve(result).then(resolve,reject)};
      return builder;
    })};
    const service=Object.create(ConversationMemoryService.prototype);
    service.supabaseService={getClient:()=>db};
    return {service,patches,filters};
  }
  const pair=[{author_type:'ai',provider_message_id:'out',message:'farewell'},{author_type:'customer',provider_message_id:'in',message:input.customerMessage}];
  it('closes only after persisted farewell and zeroes pending without deleting data',async()=>{
    const x=setup(pair); expect(await x.service.finalizeExplicitAiClosure(input)).toBe(true);
    expect(x.patches).toEqual([expect.objectContaining({attention_status:'closed',pending_count:0,pending_since:null})]);
    expect(x.filters).toEqual(expect.arrayContaining([['company_id','company'],['attention_status','ai'],['updated_at','v1'],['last_message_at','m1']]));
  });
  it('does not close on missing farewell, newer inbound or transfer',async()=>{
    for(const x of [setup([pair[1]]),setup([{author_type:'customer',provider_message_id:'new',message:'Necesito ayuda'},...pair]),setup(pair,'human')]){
      expect(await x.service.finalizeExplicitAiClosure(input)).toBe(false); expect(x.patches).toHaveLength(0);
    }
  });
  it('retains a conversation if concurrent state has changed',async()=>{const x=setup(pair,'ai',false); expect(await x.service.finalizeExplicitAiClosure(input)).toBe(false);});
});
