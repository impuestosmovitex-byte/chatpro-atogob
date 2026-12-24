import { QuickRepliesController } from './quick-replies.controller';
import { BadRequestException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { ConversationMemoryService } from './conversation-memory.service';
import { SupabaseService } from './supabase.service';

describe('MW1 respuestas rápidas: validar, crear y mostrar errores sin producción',()=>{
  const originalKey=process.env.CHATPRO_INBOX_KEY;
  beforeAll(()=>{process.env.CHATPRO_INBOX_KEY='test-only-inbox-key';});
  afterAll(()=>{
    if(originalKey===undefined) delete process.env.CHATPRO_INBOX_KEY;
    else process.env.CHATPRO_INBOX_KEY=originalKey;
  });
  function setup(){
    const inserted:any[]=[];
    const row={
      id:'00000000-0000-4000-8000-000000000002',
      company_id:'00000000-0000-4000-8000-000000000001',
      shortcut:'inter',title:'Información de envíos',
      body:'Buen día: consulta tu guía de envío.',category:'General',
      sort_order:0,is_active:true,
    };
    const query:any={
      insert:(value:any)=>{inserted.push(value);return query;},
      select:()=>query,
      single:async()=>({data:row,error:null}),
    };
    const controller=new QuickRepliesController(
      {getCompanyProfile:async()=>({
        id:row.company_id,slug:'tenant-test',name:'Tenant Test',
      })} as any,
      {getClient:()=>({from:(table:string)=>{
        if(table!=='quick_replies')throw Error('Unexpected table');
        return query;
      }})} as any,
    );
    return {controller,inserted,row};
  }
  it('crea una respuesta con título, texto, URL y atajo validado',async()=>{
    const {controller,inserted}=setup();
    const body='Buen día, consulta https://siguetuenvio.interrapidisimo.com/principal y digita tu guía.';
    const response=await controller.create(
      'test-only-inbox-key','tenant-test',{
        shortcut:'/ inter',title:'Información de envíos',
        category:'General',body,
      },
    );
    expect(response.ok).toBe(true);
    expect(inserted).toEqual([expect.objectContaining({
      shortcut:'inter',title:'Información de envíos',category:'General',body,
    })]);
  });
  it('acepta el POST HTTP real con JSON del formulario y el parser de Nest',async()=>{
    const inserted:any[]=[];
    const row={
      id:'00000000-0000-4000-8000-000000000002',
      company_id:'00000000-0000-4000-8000-000000000001',
      shortcut:'inter',title:'Información de envíos',
      body:'Consulta la guía en https://siguetuenvio.interrapidisimo.com/principal',
      category:'General',sort_order:0,is_active:true,
    };
    const q:any={
      insert:(record:any)=>{inserted.push(record);return q;},
      select:()=>q,
      single:async()=>({data:row,error:null}),
    };
    const mod=await Test.createTestingModule({
      controllers:[QuickRepliesController],
      providers:[
        {provide:ConversationMemoryService,useValue:{
          getCompanyProfile:async()=>({id:row.company_id,slug:'tenant-test',name:'Tenant Test'}),
        }},
        {provide:SupabaseService,useValue:{getClient:()=>({from:()=>q})}},
      ],
    }).compile();
    const app:INestApplication=mod.createNestApplication({rawBody:true});
    await app.init();
    try{
      const response=await request(app.getHttpServer())
        .post('/quick-replies?company=tenant-test')
        .set('x-chatpro-inbox-key','test-only-inbox-key')
        .set('content-type','application/json')
        .send({shortcut:'inter',title:row.title,body:row.body,category:row.category});
      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({ok:true,quickReply:{shortcut:'inter'}});
      expect(inserted).toEqual([expect.objectContaining({
        shortcut:'inter',title:row.title,body:row.body,
      })]);
    }finally{await app.close();}
  });
  it('explica qué falta en vez de devolver un Bad Request genérico',async()=>{
    const {controller}=setup();
    await expect(controller.create('test-only-inbox-key','tenant-test',{
      shortcut:'inter',title:'',body:'Texto',
    })).rejects.toThrow('Completa el título interno');
    await expect(controller.create('test-only-inbox-key','tenant-test',{
      shortcut:'inter',title:'Información de envíos',body:'',
    })).rejects.toThrow('Escribe el texto');
  });
  it('rechaza atajos que no cumplen la regla establecida',async()=>{
    const {controller}=setup();
    await expect(controller.create('test-only-inbox-key','tenant-test',{
      shortcut:'inter rapidísimo',title:'Información de envíos',body:'Texto',
    })).rejects.toBeInstanceOf(BadRequestException);
  });
  it('la interfaz lee directamente campos del formulario y muestra mensaje de API',()=>{
    const source=readFileSync(
      join(__dirname,'../../../app/configuracion/respuestas-rapidas/page.tsx'),
      'utf8',
    );
    expect(source).toContain('new FormData(e.currentTarget)');
    for(const key of ['shortcut','title','category','body'])
      expect(source).toContain('name="'+key+'"');
    expect(source).toContain("typeof d.message==='string'");
    expect(source).toContain('Completa el título interno.');
    expect(source).toContain('Escribe el texto de la respuesta rápida.');
    expect(source).toContain('Ya existe el atajo');
    expect(source).not.toContain("throw new Error(d.error||'No se pudo guardar.')");
  });
});