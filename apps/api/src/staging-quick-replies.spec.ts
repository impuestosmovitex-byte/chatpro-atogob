import {ForbiddenException} from '@nestjs/common';
import {QuickRepliesController} from './quick-replies.controller';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

describe('MW1 staging quick replies isolated tenant',()=>{
 const old=process.env.MW1_STAGING_MODE;
 const oldKey=process.env.CHATPRO_INBOX_KEY;
 beforeEach(()=>{
  process.env.MW1_STAGING_MODE='true';
  process.env.CHATPRO_INBOX_KEY='test-quick-replies-staging';
 });
 afterEach(()=>{
  if(old===undefined)delete process.env.MW1_STAGING_MODE;
  else process.env.MW1_STAGING_MODE=old;
  if(oldKey===undefined)delete process.env.CHATPRO_INBOX_KEY;
  else process.env.CHATPRO_INBOX_KEY=oldKey;
 });
 function setup(slug:string){
  const inserts:any[]=[];
  const row={
   id:'10000000-0000-4000-8000-000000000001',
   company_id:'20000000-0000-4000-8000-000000000002',
   shortcut:'inter',title:'Información de envíos',
   body:'Consulta tu envío.',category:'General',
   sort_order:0,is_active:true,
  };
  const q:any={insert:(value:any)=>{inserts.push(value);return q;},
   select:()=>q,single:async()=>({data:row,error:null})};
  const ctrl=new QuickRepliesController(
   {getCompanyProfile:async()=>({id:row.company_id,slug,name:'Empresa de prueba'})} as any,
   {getClient:()=>({from:()=>q})} as any,
  );
  return {ctrl,inserts,row};
 }
 it('accepts creating a valid quick reply only for the fictitious company',async()=>{
  const {ctrl,inserts}=setup('mw1-prueba-contratacion');
  const result=await ctrl.create('test-quick-replies-staging','mw1-prueba-contratacion',{
   shortcut:'/ inter',title:'Información de envíos',
   body:'Consulta tu envío con el enlace oficial.',category:'General',
  });
  expect(result).toMatchObject({ok:true,quickReply:{shortcut:'inter'}});
  expect(inserts).toHaveLength(1);
  expect(inserts[0].shortcut).toBe('inter');
  expect(inserts[0].body).toContain('Consulta tu envío');
 });
 it('never writes any quick reply for an operational tenant',async()=>{
  const {ctrl,inserts}=setup('atogob');
  await expect(ctrl.create('test-quick-replies-staging','atogob',{
   shortcut:'inter',title:'Información',body:'Texto',
  })).rejects.toBeInstanceOf(ForbiddenException);
  expect(inserts).toHaveLength(0);
 });
 it('does not accept a missing title or message',async()=>{
  const {ctrl,inserts}=setup('mw1-prueba-contratacion');
  await expect(ctrl.create('test-quick-replies-staging','mw1-prueba-contratacion',{
   shortcut:'inter',title:'',body:'Mensaje',
  })).rejects.toThrow('Completa el título interno');
  await expect(ctrl.create('test-quick-replies-staging','mw1-prueba-contratacion',{
   shortcut:'inter',title:'Título',body:'',
  })).rejects.toThrow('Escribe el texto');
  expect(inserts).toHaveLength(0);
 });
 it('preserves the safe isolated module and staging-only table permissions',()=>{
  const staging=readFileSync(join(__dirname,'staging-app.module.ts'),'utf8');
  const main=readFileSync(join(__dirname,'main.ts'),'utf8');
  const migration=readFileSync(join(__dirname,'../../../supabase/migrations/202612240001_staging_quick_replies_test_only.sql'),'utf8');
  expect(main).toContain('assertStagingIsolation()');
  expect(main).toContain('StagingAppModule');
  expect(staging).toContain('QuickRepliesController');
  expect(staging).not.toMatch(/^\s*WhatsappWebhookController,\s*$/m);
  expect(migration).toContain('enable row level security');
  expect(migration).toContain('to service_role');
  expect(migration).toContain('from public,anon,authenticated');
 });
});