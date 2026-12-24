/**
 * Read-only 24h messaging-window reference. The window is measured from the
 * customer's latest INBOUND message, never from advisor/AI outgoing activity.
 * This helper doesn't mutate chats, entitlements, or provider delivery state.
 *
 * A bulk query covers common cases; if the API row cap hides a session's last
 * inbound, fall back to one indexed lookup for that session. Never infer a
 * customer timestamp from the general last_message_at (which includes sends).
 */
export type InboxWindowSession = {
  id: string;
  customerPhone: string;
  context?: Record<string, unknown> | null;
  restricted?: boolean;
};
export type InboxWindowDatabase = {
  from: (table: string) => any;
};

const MAX_BATCH_ROWS = 1000;
const FALLBACK_CONCURRENCY = 6;
function isSocial(session: InboxWindowSession): boolean {
  const channel=session.context?.channel;
  return channel==='instagram' || channel==='messenger' ||
    session.customerPhone.startsWith('instagram:') ||
    session.customerPhone.startsWith('messenger:');
}

export async function loadLastCustomerMessageTimes(
  client: InboxWindowDatabase,
  companyId: string,
  sessions: InboxWindowSession[],
): Promise<Map<string,string>> {
  const bySession=new Map<string,string>();
  if(!companyId || sessions.length===0)return bySession;
  // Synthetic automation history identifiers are not UUID DB session IDs.
  // Passing them to PostgREST's UUID filter would invalidate the full batch.
  const isRealSession = (s: InboxWindowSession): boolean =>
    !s.restricted && s.context?.read_only_automation !== true &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s.id);
  const eligible=sessions.filter(isRealSession);
  const groups=[
    {table:'conversations',ids:eligible.filter(s=>!isSocial(s)).map(s=>s.id)},
    {table:'social_conversations',ids:eligible.filter(s=>isSocial(s)).map(s=>s.id)},
  ];
  for(const {table,ids:allIds} of groups){
    for(let offset=0;offset<allIds.length;offset+=50){
      const ids=allIds.slice(offset,offset+50);
      if(!ids.length)continue;
      const {data,error}=await client.from(table)
        .select('session_id,created_at')
        .eq('company_id',companyId)
        .eq('author_type','customer')
        .in('session_id',ids)
        .order('created_at',{ascending:false})
        .limit(MAX_BATCH_ROWS);
      if(error)throw new Error('No se pudo consultar la última respuesta del cliente.');
      for(const r of data||[]){
        if(typeof r.session_id==='string' && ids.includes(r.session_id) &&
           typeof r.created_at==='string' && !bySession.has(r.session_id))
          bySession.set(r.session_id,r.created_at);
      }
      // A session with no incoming row in the capped group is checked on
      // its own. Truly message-less sessions stay "unknown", never red.
      const missing=ids.filter(id=>!bySession.has(id));
      for(let i=0;i<missing.length;i+=FALLBACK_CONCURRENCY){
        const chunk=missing.slice(i,i+FALLBACK_CONCURRENCY);
        const values=await Promise.all(chunk.map(async id=>{
          const {data:row,error:err}=await client.from(table)
            .select('created_at')
            .eq('company_id',companyId)
            .eq('session_id',id)
            .eq('author_type','customer')
            .order('created_at',{ascending:false})
            .limit(1).maybeSingle();
          if(err)throw new Error('No se pudo consultar la ventana individual de respuesta.');
          return {id,time:row?.created_at};
        }));
        for(const {id,time} of values){
          if(typeof time==='string')bySession.set(id,time);
        }
      }
    }
  }
  return bySession;
}
