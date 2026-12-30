import {WhatsappMessagingService} from './whatsapp-messaging.service';
import {canClaimNext,queueIdsFor,readQueueSettings,type QueueRow} from './inbox-queue';
import {InboxController} from './inbox.controller';
describe('multi-tenant queue',()=>{
 it('defaults to priority + FIFO and honors explicit company overrides',()=>{
  expect(readQueueSettings(undefined)).toMatchObject({mode:'mixed',prioritizeExpiry:true,takeNextEnabled:true});
  expect(readQueueSettings({mode:'recent',prioritizeExpiry:false,takeNextEnabled:false})).toMatchObject({mode:'recent',prioritizeExpiry:false,takeNextEnabled:false});
 });
 it('defaults to five active and five idle minutes and bounds tenant settings',()=>{
  expect(readQueueSettings({})).toMatchObject({activeLimit:5,idleMinutes:5,requireAttentionTag:true});
  expect(readQueueSettings({activeLimit:90,idleMinutes:0,attentionTags:[' Venta ','Venta','']})).toMatchObject({activeLimit:30,idleMinutes:1,attentionTags:['Venta']});
 });
 it('uses only existing waiting take permissions',()=>{
  const config=readQueueSettings({});
  expect(canClaimNext({isFullAccess:false,permissions:new Set(['inbox.take_ai'])},config)).toBe(false);
  expect(canClaimNext({isFullAccess:false,permissions:new Set(['inbox.take_waiting'])},config)).toBe(true);
  expect(canClaimNext({isFullAccess:true,permissions:new Set()},readQueueSettings({takeNextEnabled:false}))).toBe(false);
 });
 it('keeps ranked oldest rows across every channel and respects advisor filters',()=>{
  const row=(i:number,channel:string,attention_status='waiting',assigned_user:string|null=null):QueueRow=>({session_id:String(i),channel,attention_status,assigned_user,last_customer_at:null,wait_since:null,urgent:false});
  const rows=[row(1,'whatsapp'),row(2,'instagram'),row(3,'whatsapp','human','advisor'),row(4,'messenger')];
  expect(queueIdsFor(rows,'whatsapp','waiting','',0,20)).toEqual(['1']);
  expect(queueIdsFor(rows,'social','all','',0,20)).toEqual(['2','4']);
  expect(queueIdsFor(rows,'whatsapp','human','advisor',0,20)).toEqual(['3']);
 });
 it('checks actor permission before invoking the tenant-scoped atomic claim',async()=>{
  const ctrl:any=Object.create(InboxController.prototype);
  ctrl.authorize=jest.fn();
  ctrl.conversationMemoryService={getCompanyProfile:jest.fn(async()=>({id:'company-a',settings:{}})),recordQueueAssignment:jest.fn(async()=>{})};
  ctrl.actor=jest.fn(async()=>({userId:'advisor-a',fullName:'Asesor',permissions:new Set(['inbox.take_ai']),isFullAccess:false}));
  const rpc=jest.fn(async()=>({data:[{session_id:'session-a',channel:'whatsapp'}],error:null}));
  ctrl.supabaseService={getClient:()=>({rpc})};
  await expect(ctrl.takeNextConversation('key','user','advisor-a','Asesor','company-a','advisor','tenant-a')).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalled();
  ctrl.actor.mockResolvedValueOnce({userId:'advisor-a',fullName:'Asesor',permissions:new Set(['inbox.take_waiting']),isFullAccess:false});
  expect(await ctrl.takeNextConversation('key','user','advisor-a','Asesor','company-a','advisor','tenant-a')).toEqual({ok:true,sessionId:'session-a',channel:'whatsapp'});
  expect(rpc).toHaveBeenCalledWith('mw1_claim_next_conversation',expect.objectContaining({p_company:'company-a',p_user:'advisor-a'}));
 });
});

describe('Interactive area menu',()=>{
 it('uses only supported menus and honors opt out',()=>{
 const api:any=Object.create(WhatsappMessagingService.prototype);
 const menu='Hola\n\n1. Ventas\n2. Servicio al cliente\n3. Otros asuntos';
 const end='\n\nRespóndeme con el número o el nombre de la opción.';
 expect(api.areaMenu(menu+end).action.buttons.map((b:any)=>b.reply.title)).toEqual(['Ventas','Servicio al cliente','Otros asuntos']);
 expect(api.areaMenu(menu+'\n4. Otra'+end)).toBeNull();
 expect(api.areaMenu('Texto del asesor')).toBeNull();
 expect(readQueueSettings({areaButtons:false}).areaButtons).toBe(false);
 });
});
describe('advisor closure disposition',()=>{
 const setup=()=>{
  const ctrl:any=Object.create(InboxController.prototype);
  ctrl.authorize=jest.fn();ctrl.actor=jest.fn(async()=>({userId:'advisor-a',fullName:'Asesor',permissions:new Set(['inbox.close']),isFullAccess:false}));
  ctrl.assertManageOwn=jest.fn();
  ctrl.metaSocialInboxService={getConversation:jest.fn(async()=>null)};
  const session={attentionStatus:'human',assignedToUserId:'advisor-a',takenAt:'2026-12-30T14:00:00Z',lastMessageAt:'2026-12-30T15:00:00Z',context:{}};
  ctrl.conversationMemoryService={getCompanyProfile:jest.fn(async()=>({id:'company-a',slug:'tenant-a',name:'Tenant A',settings:{}})),getInboxConversation:jest.fn(async()=>({company:{id:'company-a'},session})),assignWaitingSessionsToAdvisor:jest.fn(async()=>1)};
  const rpc=jest.fn(async(name:string)=>name==='mw1_finish_advisor_chat'?{data:true,error:null}:{data:[{session_id:'next-a',work_state:'active',channel:'whatsapp',wait_since:'2026-12-30T14:01:00Z'}],error:null});
  ctrl.supabaseService={getClient:()=>({rpc})};
  const close=(body:any)=>ctrl.closeConversation('key','user','advisor-a','Asesor','company-a','advisor','tenant-a','session-a',body);
  return {ctrl,rpc,close};
 };
 it('requires an explicit result and rejects stale conversation previews',async()=>{
   const {close,rpc}=setup();
   await expect(close({})).rejects.toThrow('Selecciona el resultado');
   await expect(close({closeResult:'resolved',closeLastMessageAt:'2026-12-30T14:00:00Z'})).rejects.toThrow('Llegó un mensaje nuevo');
   expect(rpc).not.toHaveBeenCalled();
 });
 it('persists the result before selecting the next active chat',async()=>{
   const {close,rpc}=setup();
   await expect(close({closeResult:'resolved',closeTag:'Solucionado',closeLastMessageAt:'2026-12-30T15:00:00Z'})).resolves.toEqual({ok:true,disposition:'resolved',status:'closed',nextSessionId:'next-a'});
   expect(rpc).toHaveBeenCalledWith('mw1_finish_advisor_chat',expect.objectContaining({p_company:'company-a',p_user:'advisor-a',p_result:'resolved',p_tag:'Solucionado'}));
 });
 it('keeps unresolved requests in the waiting queue',async()=>{
   const {close}=setup();
   await expect(close({closeResult:'not_resolved',closeLastMessageAt:'2026-12-30T15:00:00Z'})).resolves.toMatchObject({status:'waiting',nextSessionId:'next-a'});
 });
});
