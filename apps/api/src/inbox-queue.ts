export type QueueSettings = { areaButtons?:boolean; mode:'fifo'|'recent'|'mixed'; prioritizeExpiry:boolean; takeNextEnabled:boolean };
export function readQueueSettings(value: unknown): QueueSettings {
 const s=value && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : {};
 return {...(s.areaButtons===false?{areaButtons:false}:{}),mode:s.mode==='fifo'||s.mode==='recent'?s.mode:'mixed',prioritizeExpiry:s.prioritizeExpiry!==false,takeNextEnabled:s.takeNextEnabled!==false};
}
export type QueueRow={session_id:string;channel:string;attention_status:string;wait_since:string|null;last_customer_at:string|null;urgent:boolean;assigned_user:string|null};
export function queueIdsFor(rows:QueueRow[], channel:'whatsapp'|'social',status:string,advisor:string,offset:number,limit:number):string[]{
 const eligible=rows.filter(r=>(channel==='whatsapp'?r.channel==='whatsapp':r.channel!=='whatsapp')&&(status==='all'||r.attention_status===status)&&(!advisor||r.assigned_user===advisor));
 // Include the first page and the current page: urgent/old work must be
 // visible even when a light refresh or legacy history page is requested.
 const size=Math.min(50,Math.max(20,limit||20));
 return [...new Set([...eligible.slice(0,size),...eligible.slice(Math.max(0,offset),Math.max(0,offset)+size)].map(r=>r.session_id))];
}
export function canClaimNext(actor:{isFullAccess:boolean;permissions:Set<string>},settings:QueueSettings){
 return settings.takeNextEnabled && (actor.isFullAccess||actor.permissions.has('inbox.take_all')||actor.permissions.has('inbox.take_waiting')||actor.permissions.has('inbox.take'));
}
