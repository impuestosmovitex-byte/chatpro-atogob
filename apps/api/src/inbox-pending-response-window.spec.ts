import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {getResponseWindowStatus,formatResponseWindowRemaining} from '../../../app/lib/inbox-response-window';
import {loadLastCustomerMessageTimes} from './inbox-last-customer-message';

const read=(path:string)=>readFileSync(join(__dirname,path),'utf8');
const now=Date.parse('2026-12-24T14:00:00.000Z');
const at=(ms:number)=>new Date(now-ms).toISOString();
const hour=3600000;

describe('MW1 advisor queue must clear after take or transfer',()=>{
  it('all three WhatsApp routes clear stale pending counters on assignment',()=>{
    const src=read('conversation-memory.service.ts');
    const take=src.slice(src.indexOf('async takeConversation('),src.indexOf('private async assertConversationCanClose('));
    expect(take).toContain("attention_status: 'human'");
    expect(take).toContain('assigned_to_user_id: userId');
    expect(take).toContain('pending_count: 0');
    expect(take).toContain('pending_since: null');

    const auto=src.slice(src.indexOf("await this.saveHandoffStatus(sessionId, nextContext, 'assigned')"),
                         src.indexOf('async assignWaitingSessionsToAdvisor('));
    expect(auto).toContain('pending_count: 0');
    expect(auto).toContain('pending_since: null');

    const queued=src.slice(src.indexOf('async assignWaitingSessionsToAdvisor('),
                           src.indexOf('private async saveHandoffStatus('));
    expect(queued).toContain('pending_count: 0');
    expect(queued).toContain('pending_since: null');
  });
  it('old handoff context cannot re-add pending_count to a human-taken conversation',()=>{
    const src=read('conversation-memory.service.ts');
    expect(src).toContain("sessionRow?.attention_status === 'waiting' &&");
    expect(src).toContain("!sessionRow?.assigned_to_user_id");
    expect(src).toContain('if (handoffPending && waitingForAdvisor)');
  });
  it('pending queue is solely waiting and unassigned; human chats remain in recent all/own',()=>{
    const src=read('conversation-memory.service.ts');
    const list=src.slice(src.indexOf('async listInboxSessions('),
                         src.indexOf('async listClients('));
    expect(list).toContain(".eq('attention_status', 'waiting')\n        .is('assigned_to_user_id', null)");
    expect((list.match(/\.neq\('attention_status', 'waiting'\)/g)||[]).length).toBe(2);
    expect(list).not.toContain(".gt('pending_count', 0)");
  });
  it('social take and transfers clear pending and exclude assigned waiting conversations',()=>{
    const src=read('meta-social-inbox.service.ts');
    const part=src.slice(src.indexOf('async takeConversation('),
                         src.indexOf('private async assertSocialConversationCanClose('));
    expect(part).toContain('pending_count: 0');
    expect(part).toContain('pending_since: null');
    const list=src.slice(src.indexOf('async listSessions('),
                         src.indexOf('async getConversation('));
    expect(list).toContain("status === 'waiting'");
    expect(list).toContain("query.is('assigned_to_user_id', null)");
    const controller=read('inbox.controller.ts');
    expect(controller).toContain("session.attentionStatus === 'waiting' && !session.assignedToUserId");
  });
  it('UI removes transferred/taken sessions from waiting immediately and during 5-second refresh',()=>{
    const src=read('../../../app/page.tsx');
    expect(src).toContain('if (filter === "waiting")');
    expect(src).toContain('incomingIds.has(session.id)');
    expect(src).toContain('session.attentionStatus === "waiting"');
    expect(src).toContain('!session.assignedToUserId');
    expect(src).toContain('item.attentionStatus === "waiting" && !item.assignedToUserId');
  });
});

describe('24-hour standard response window from customer inbound ONLY',()=>{
  it('changes to amber with at most 3h remaining and red at exact 24h',()=>{
    expect(getResponseWindowStatus(at(20*hour),'whatsapp',now).kind).toBe('open');
    expect(getResponseWindowStatus(at(21*hour-1),'whatsapp',now).kind).toBe('open');
    expect(getResponseWindowStatus(at(21*hour),'whatsapp',now).kind).toBe('soon');
    expect(getResponseWindowStatus(at(24*hour-1),'whatsapp',now).kind).toBe('soon');
    expect(getResponseWindowStatus(at(24*hour),'whatsapp',now).kind).toBe('expired');
    expect(getResponseWindowStatus(at(30*hour),'instagram',now).kind).toBe('expired');
  });
  it('never makes up timestamps from advisor replies or malformed input',()=>{
    expect(getResponseWindowStatus(null,'whatsapp',now).kind).toBe('unknown');
    expect(getResponseWindowStatus('bad date','whatsapp',now).kind).toBe('unknown');
    expect(getResponseWindowStatus(at(30*hour),'manual',now).kind).toBe('unknown');
    expect(getResponseWindowStatus(new Date(now+3*hour).toISOString(),'whatsapp',now).kind).toBe('unknown');
    expect(formatResponseWindowRemaining(2*hour+10*60000)).toBe('2 h 10 min');
  });
  it('uses the last inbound per channel scoped by company and never writes',async()=>{
    const ids={
      whatsapp:'11111111-1111-4111-8111-111111111111',
      instagram:'22222222-2222-4222-8222-222222222222',
      messenger:'33333333-3333-4333-8333-333333333333',
    };
    const queries:any[]=[];
    function query(table:string){
      let company='', author='', idsFilter:string[]=[];
      const q:any={
        select:()=>q,
        eq:(key:string,value:string)=>{if(key==='company_id')company=value;
          if(key==='author_type')author=value;return q;},
        in:(key:string,value:string[])=>{idsFilter=value;return q;},
        order:()=>q,
        limit:()=>Promise.resolve({data:table==='conversations'
            ?[{session_id:ids.whatsapp,created_at:at(23*hour)}]
            :[{session_id:ids.instagram,created_at:at(19*hour)},
              {session_id:ids.messenger,created_at:at(26*hour)}],
          error:null}),
      };
      queries.push({table,get company(){return company},get author(){return author},
        get ids(){return idsFilter}});
      return q;
    }
    const times=await loadLastCustomerMessageTimes({from:query},'company-one',[
      {id:ids.whatsapp,customerPhone:'573001112222',context:{channel:'whatsapp'}},
      {id:ids.instagram,customerPhone:'instagram:recipient',context:{channel:'instagram'}},
      {id:ids.messenger,customerPhone:'messenger:recipient',context:{channel:'messenger'}},
    ]);
    expect(times.size).toBe(3);
    expect(getResponseWindowStatus(times.get(ids.whatsapp),'whatsapp',now).kind).toBe('soon');
    expect(getResponseWindowStatus(times.get(ids.instagram),'instagram',now).kind).toBe('open');
    expect(getResponseWindowStatus(times.get(ids.messenger),'messenger',now).kind).toBe('expired');
    expect(queries.every(x=>x.company==='company-one'&&x.author==='customer')).toBe(true);
    expect(queries.map(x=>x.table).sort()).toEqual(['conversations','social_conversations']);
  });
  it('UI highlights only human/waiting, suggests approved templates only for WhatsApp',()=>{
    const page=read('../../../app/page.tsx');
    const css=read('../../../app/globals.css');
    expect(page).toContain('session.lastCustomerMessageAt');
    expect(page).toContain('formatResponseWindowRemaining');
    expect(page).toContain('24 h vencidas · Plantilla');
    expect(page).toContain('Ver plantillas aprobadas');
    expect(page).toContain('las plantillas de WhatsApp no aplican aquí');
    expect(page).toContain('if (\n    session.attentionStatus !== "waiting" &&');
    expect(css).toContain('.response-window-pill.response-window-soon');
    expect(css).toContain('.response-window-pill.response-window-expired');
    expect(css).toContain('@media (max-width: 760px)');
  });
});
