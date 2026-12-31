import { preventiveFollowup } from './preventive-followup-policy';
describe('preventive followup', () => {
  const now = Date.parse('2026-12-26T15:00:00Z');
  const at = (h: number) => new Date(now - 3600000*h).toISOString();
  const base = {status:'human',lastInboundAt:at(15),lastAdvisorAt:null,latestAuthor:'customer',now};
  it('returns assigned unresolved chat to AI after 15h',()=>expect(preventiveFollowup(base)).toBe('return_to_ai'));
  it('returns an assigned unresolved handoff after 15h',()=>expect(preventiveFollowup({...base,latestAuthor:'ai',pendingHandoff:true})).toBe('return_to_ai'));
  it('does not interrupt recent assignment',()=>expect(preventiveFollowup({...base,takenAt:at(1)})).toBeNull());
  it('does not send before 15h',()=>expect(preventiveFollowup({...base,lastInboundAt:at(14.99)})).toBeNull());
  it('keeps answered chat untouched',()=>expect(preventiveFollowup({...base,lastAdvisorAt:at(1)})).toBeNull());
  it('waits until hour 22 for an unassigned handoff',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(21.999)})).toBeNull());
  it('sends confirmation without removing waiting case',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(22)})).toBe('preserve_waiting'));
  it('keeps handoff when latest AI message is a transfer notice',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(23),latestAuthor:'assistant',pendingHandoff:true})).toBe('preserve_waiting'));
  it.each(Array.from({length:60},(_,minute)=>minute))('hourly sweep catches all minute offsets (%i) before expiry',minute=>{
    const waiting={...base,status:'waiting',lastInboundAt:at(22+minute/60)};
    expect(preventiveFollowup(waiting)).toBe('preserve_waiting');
    expect(preventiveFollowup({...base,lastInboundAt:at(15+minute/60)})).toBe('return_to_ai');
  });
  it('allows catch-up at hour 23 but retains the one-minute expiry guard',()=>{
    const waiting={...base,status:'waiting'};
    expect(preventiveFollowup({...waiting,lastInboundAt:at(23+58/60)})).toBe('preserve_waiting');
    expect(preventiveFollowup({...waiting,lastInboundAt:at(23+59/60)})).toBeNull();
    expect(preventiveFollowup({...waiting,lastInboundAt:at(24)})).toBeNull();
  });
  it('does not follow up an already answered waiting conversation at 22h',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(22),lastAdvisorAt:at(21)})).toBeNull());
  it('does not repeat a preventive check-in at the next hourly sweep',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(23),latestSource:'preventive_followup'})).toBeNull());
  it('rejects expired and near-expiry messages',()=>{expect(preventiveFollowup({...base,lastInboundAt:at(24)})).toBeNull();expect(preventiveFollowup({...base,lastInboundAt:at(23.99)})).toBeNull()});
  it('does not send twice in same window',()=>expect(preventiveFollowup({...base,alreadyAttempted:true})).toBeNull());
  it('ignores closed and AI chats',()=>{expect(preventiveFollowup({...base,status:'closed'})).toBeNull();expect(preventiveFollowup({...base,status:'ai'})).toBeNull()});
  it('keeps assigned waiting chat untouched',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(23),assigned:true})).toBeNull());
  it('rejects missing and future inbound dates',()=>{expect(preventiveFollowup({...base,lastInboundAt:null})).toBeNull();expect(preventiveFollowup({...base,lastInboundAt:at(-1)})).toBeNull()});
});

import { FOLLOWUP_TEXT, FOLLOWUP_BUTTON_HISTORY, FOLLOWUP_RESOLVED_ID, FOLLOWUP_HELP_ID, followupInteractivePayload, parseFollowupReply, isCurrentFollowupReply } from './preventive-followup-policy';
describe('preventive interactive response',()=>{
  const current={author_type:'customer',provider_message_id:'inbound',message:'Ya resuelta'};
  const previous={author_type:'ai',provider_message_id:'followup',message_source:'preventive_followup',message:FOLLOWUP_TEXT};
  const base={current,previous,inboundId:'inbound',attemptProviderId:'followup',status:'waiting',assigned:false};
  it('builds exactly two native reply buttons',()=>{
    const payload=followupInteractivePayload();
    expect(payload.type).toBe('button');
    expect(payload.action.buttons.map(b=>b.reply.id)).toEqual([FOLLOWUP_RESOLVED_ID,FOLLOWUP_HELP_ID]);
    expect(payload.action.buttons.every(b=>b.reply.title.length<=20)).toBe(true);
  });
  it.each(['Ya resuelta','Ya resuelto','Ya está resuelta','Ya quedó resuelto, gracias'])('recognizes %s',value=>expect(parseFollowupReply(value)).toBe('resolved'));
  it.each(['Necesito ayuda','Aún necesito ayuda','Necesito ayuda por favor'])('recognizes %s',value=>expect(parseFollowupReply(value)).toBe('help'));
  it.each(['No está resuelto','Ya resuelta pero tengo otra pregunta','¿Ya resuelto?','Gracias','No necesito ayuda'])('does not close mixed or ambiguous reply %s',value=>expect(parseFollowupReply(value)).toBeNull());
  it('uses explicit native IDs, rejects unrelated button IDs',()=>{
    expect(parseFollowupReply('Ya resuelto',FOLLOWUP_RESOLVED_ID)).toBe('resolved');
    expect(parseFollowupReply('Necesito ayuda',FOLLOWUP_HELP_ID)).toBe('help');
    expect(parseFollowupReply('Ya resuelto','other')).toBeNull();
  });
  it('requires the exact preceding sent followup, current inbound and unassigned AI/waiting status',()=>{
    expect(isCurrentFollowupReply(base)).toBe(true);
    expect(isCurrentFollowupReply({...base,status:'ai',quotedId:'followup',previous:{...previous,message:FOLLOWUP_BUTTON_HISTORY}})).toBe(true);
    for(const bad of [{assigned:true},{status:'human'},{status:'closed'},{inboundId:'stale'},{quotedId:'older'},{attemptProviderId:'other'},{previous:{...previous,message_source:null}},{previous:{...previous,message:'other'}},{previous:{...previous,author_type:'advisor'}}]) expect(isCurrentFollowupReply({...base,...bad})).toBe(false);
  });
});
