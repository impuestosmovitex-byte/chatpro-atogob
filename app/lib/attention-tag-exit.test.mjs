import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requiresAttentionTagOnExit } from './attention-tag-exit.ts';
const base={sessionId:'chat-a',visit:{sessionId:'chat-a',engaged:true},required:true,ownHumanChat:true,restricted:false,exempt:false,attentionTag:'',contactTags:[]};
test('explicit exit of a newly opened untagged owned chat prompts',()=>assert.equal(requiresAttentionTagOnExit(base),true));
test('initial opening, automatic next and stale selected chat do not prompt',()=>{
  for(const visit of [null,{sessionId:'chat-a',engaged:false},{sessionId:'chat-b',engaged:true}]) assert.equal(requiresAttentionTagOnExit({...base,visit}),false);
});
test('existing contact or attention tag avoids repeat prompt',()=>{
  assert.equal(requiresAttentionTagOnExit({...base,attentionTag:'Venta'}),false);
  assert.equal(requiresAttentionTagOnExit({...base,contactTags:['Problemas']}),false);
});
test('disabled rule, another advisor, restricted and system chats remain exempt',()=>{
  for(const extra of [{required:false},{ownHumanChat:false},{restricted:true},{exempt:true}]) assert.equal(requiresAttentionTagOnExit({...base,...extra}),false);
});
