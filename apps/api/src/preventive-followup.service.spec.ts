import { PreventiveFollowupService, PREVENTIVE_FOLLOWUP_CRON } from './preventive-followup.service';
import { FOLLOWUP_TEXT, FOLLOWUP_BUTTON_HISTORY } from './preventive-followup-policy';

describe('preventive followup worker (isolated provider and database)', () => {
  it('schedules exactly once per hour at minute zero',()=>expect(PREVENTIVE_FOLLOWUP_CRON).toBe('0 * * * *'));
  const key = 'mw1_preventive_followup_attempts';
  function setup(decision = 'return_to_ai', channel = 'whatsapp') {
    const snapshot = {
      row: { attention_status: decision === 'return_to_ai' ? 'human' : 'waiting',
        updated_at: 'original-update', last_message_at: 'original-message',
        pending_count: 2, pending_since: 'original-pending' },
      recipient: 'test-recipient', inboundId: 'in-1',
      inboundAt: new Date(Date.now() - (decision === 'preserve_waiting' ? 22 : 15) * 3600000).toISOString(), decision,
    };
    const writes: Array<{table: string; patch: any; filters: any[]}> = [];
    let claimError: any = null;
    let updatedRows: any[] = [{id:'session'}];
    const db = { from: jest.fn((table: string) => {
      let result: any = { data: [], error: null };
      let filters: any[] = [];
      const b: any = {
        insert: jest.fn((patch: any) => {
          writes.push({table,patch,filters});
          if(table === key) result = {data:{id:'attempt'},error:claimError};
          return b;
        }),
        update: jest.fn((patch: any) => {
          writes.push({table,patch,filters});
          result = {data: table === key ? [] : updatedRows,error:null};
          return b;
        }),
        eq: jest.fn((...args: any[]) => { filters.push(args); return b; }),
        select: jest.fn(() => b),
        single: jest.fn(() => b),
        maybeSingle: jest.fn(() => { result = {data:{settings:{}},error:null}; return b; }),
        then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve,reject),
      };
      return b;
    })};
    const wa = {sendPreventiveCheckIn: jest.fn().mockResolvedValue({messageId:'provider-1',historyText:FOLLOWUP_BUTTON_HISTORY})};
    const memory = {saveMessage: jest.fn().mockResolvedValue('saved')};
    const social = {sendPreventiveFollowup:jest.fn().mockResolvedValue('provider-social')};
    const service = new PreventiveFollowupService({getClient:()=>db} as any,wa as any,memory as any,social as any);
    const inspect = jest.spyOn(service as any,'inspect').mockResolvedValue(snapshot);
    const deliver = () => (service as any).deliver('company',channel,'session','in-1');
    return {service,wa,memory,social,db,snapshot,inspect,deliver,writes,
      setClaimError:(e:any)=>{claimError=e;}, setUpdatedRows:(r:any[])=>{updatedRows=r;}};
  }
  it('hands back to AI at 15h only after provider acceptance and retains pending request', async()=>{
    const x=setup(); await x.deliver();
    expect(x.wa.sendPreventiveCheckIn).toHaveBeenCalledWith('company','test-recipient');
    expect(x.memory.saveMessage).toHaveBeenCalledWith(expect.objectContaining({messageSource:'preventive_followup',providerMessageId:'provider-1',message:FOLLOWUP_BUTTON_HISTORY}));
    expect(x.writes.find(w=>w.table===key&&w.patch.status==='sent')).toBeDefined();
    const session=x.writes.find(w=>w.table==='conversation_sessions')!;
    expect(session.patch).toMatchObject({attention_status:'ai',assigned_to_user_id:null,pending_count:2,pending_since:'original-pending'});
    expect(session.filters).toEqual(expect.arrayContaining([['attention_status','human'],['updated_at','original-update'],['last_message_at','original-message']]));
  });
  it('keeps the waiting advisor state intact at 22h (Instagram)',async()=>{
    const x=setup('preserve_waiting','instagram'); await x.deliver();
    expect(x.social.sendPreventiveFollowup).toHaveBeenCalledWith(expect.objectContaining({channel:'instagram',text:FOLLOWUP_TEXT}));
    expect(x.wa.sendPreventiveCheckIn).not.toHaveBeenCalled();
    expect(x.writes.find(w=>w.table==='social_conversations')).toBeDefined();
    const patch=x.writes.find(w=>w.table==='social_conversation_sessions')!.patch;
    expect(patch.pending_count).toBe(2); expect(patch.attention_status).toBeUndefined(); expect(patch.assigned_to_user_id).toBeUndefined();
  });
  it('never sends a duplicate claim',async()=>{
    const x=setup(); x.setClaimError({code:'23505'}); await x.deliver();
    expect(x.wa.sendPreventiveCheckIn).not.toHaveBeenCalled(); expect(x.writes).toHaveLength(1);
  });
  it('cancels when a newer inbound or transfer makes snapshot ineligible',async()=>{
    const x=setup(); x.inspect.mockResolvedValue(null); await x.deliver();
    expect(x.wa.sendPreventiveCheckIn).not.toHaveBeenCalled(); expect(x.writes[1].patch.status).toBe('cancelled');
  });
  it('retains state and records uncertain provider transmission without a retry',async()=>{
    const x=setup(); x.wa.sendPreventiveCheckIn.mockRejectedValue(new Error('test timeout')); await x.deliver();
    expect(x.wa.sendPreventiveCheckIn).toHaveBeenCalledTimes(1); expect(x.writes[1].patch.status).toBe('uncertain');
    expect(x.memory.saveMessage).not.toHaveBeenCalled(); expect(x.writes.some(w=>w.table==='conversation_sessions')).toBe(false);
  });
  it('does not override newer session state when CAS fails',async()=>{
    const x=setup(); x.setUpdatedRows([]); await x.deliver();
    expect(x.wa.sendPreventiveCheckIn).toHaveBeenCalledTimes(1);
    expect(x.writes.filter(w=>w.table==='conversation_sessions')).toHaveLength(1);
  });
  it('does not issue requests when feature is disabled',async()=>{
    const x=setup(); const previous=process.env.MW1_PREVENTIVE_FOLLOWUP_MODE;
    try { delete process.env.MW1_PREVENTIVE_FOLLOWUP_MODE; await x.service.sweep(); expect(x.db.from).not.toHaveBeenCalled(); }
    finally { if(previous!==undefined) process.env.MW1_PREVENTIVE_FOLLOWUP_MODE=previous; }
  });
});
