export const DEFAULT_ATTENTION_TAGS=['Interesado en comprar','Compra realizada','Pendiente de pago','Seguimiento de venta','Seguimiento de pedido','Cambio o garantía','No interesado','Otros asuntos'];
export type QueueSettings = { activeLimit:number;idleMinutes:number;requireAttentionTag:boolean;attentionTags:string[]; areaButtons?:boolean; mode:'fifo'|'recent'|'mixed'; prioritizeExpiry:boolean; takeNextEnabled:boolean };
export function readQueueSettings(value: unknown): QueueSettings {
 const s=value && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : {};
 const num=(v:unknown,max:number)=>typeof v==='number'&&Number.isInteger(v)?Math.max(1,Math.min(max,v)):5;
 const tags=Array.isArray(s.attentionTags)?[...new Set(s.attentionTags.filter((t):t is string=>typeof t==='string').map(t=>t.trim().slice(0,80)).filter(Boolean))].slice(0,30):[];
 return {activeLimit:num(s.activeLimit,30),idleMinutes:num(s.idleMinutes,60),requireAttentionTag:s.requireAttentionTag!==false,attentionTags:tags.length?tags:DEFAULT_ATTENTION_TAGS,...(s.areaButtons===false?{areaButtons:false}:{}),mode:s.mode==='fifo'||s.mode==='recent'?s.mode:'mixed',prioritizeExpiry:s.prioritizeExpiry!==false,takeNextEnabled:s.takeNextEnabled!==false};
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
