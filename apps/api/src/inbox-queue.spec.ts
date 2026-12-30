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