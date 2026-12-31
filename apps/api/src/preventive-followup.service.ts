import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SupabaseService } from './supabase.service';
import { WhatsappMessagingService } from './whatsapp-messaging.service';
import { ConversationMemoryService } from './conversation-memory.service';
import { MetaSocialAiService } from './meta-social-ai.service';
import { activeTemporaryAutoReply } from './temporary-auto-reply';
import { FOLLOWUP_TEXT, isFollowupText, preventiveFollowup } from './preventive-followup-policy';

export const PREVENTIVE_FOLLOWUP_CRON = '0 * * * *';
const KEY = 'mw1_preventive_followup_attempts';
const H = 3600000;
type Channel = 'whatsapp' | 'instagram' | 'messenger';
const tables = (channel: Channel) => channel === 'whatsapp'
  ? { sessions: 'conversation_sessions', messages: 'conversations' }
  : { sessions: 'social_conversation_sessions', messages: 'social_conversations' };

@Injectable()
export class PreventiveFollowupService {
  private running = false;
  private readonly logger = new Logger(PreventiveFollowupService.name);
  constructor(
    private readonly supabase: SupabaseService,
    private readonly whatsapp: WhatsappMessagingService,
    private readonly memory: ConversationMemoryService,
    private readonly social: MetaSocialAiService,
  ) {}

  onModuleInit(): void {
    const mode = process.env.MW1_PREVENTIVE_FOLLOWUP_MODE?.trim();
    if (mode === 'enabled' || mode === 'dry-run') {
      this.logger.log(`Preventive followup schedule=${PREVENTIVE_FOLLOWUP_CRON} mode=${mode} scope=atogob`);
    }
  }

  // Hourly at minute 0; the 22h threshold leaves a full extra hour of margin.
  @Cron(PREVENTIVE_FOLLOWUP_CRON)
  async sweep(): Promise<void> {
    const mode = process.env.MW1_PREVENTIVE_FOLLOWUP_MODE?.trim();
    // Explicit opt-in, scoped to ATOGOB; never automatically enabled in staging.
    if (this.running || !['dry-run','enabled'].includes(mode || '')) return;
    this.running = true;
    try {
      const db = this.supabase.getClient();
      const { data: company, error } = await db.from('companies').select('id').eq('slug','atogob').maybeSingle();
      if (error || !company) return;
      const cfg = await db.from('company_settings').select('settings').eq('company_id',company.id).maybeSingle();
      if (cfg.error || activeTemporaryAutoReply(cfg.data?.settings || {})) return;
      let candidates = 0;
      for (const channel of ['whatsapp','instagram','messenger'] as const) {
        const t = tables(channel);
        for (let offset = 0; offset < 2000; offset += 100) {
          let query = db.from(t.sessions).select('id')
            .eq('company_id',company.id).in('attention_status',['waiting','human'])
            .gt('last_message_at',new Date(Date.now()-24*H).toISOString())
            .order('last_message_at',{ascending:true}).order('id',{ascending:true}).range(offset,offset+99);
          query = query.eq('channel',channel);
          const rows = await query;
          if (rows.error) throw rows.error;
          if (!rows.data?.length) break;
          for (const row of rows.data) {
            try {
              const eligible = await this.inspect(company.id,channel,row.id);
              if (!eligible) continue;
              candidates++;
              if (mode === 'enabled') await this.deliver(company.id,channel,row.id,eligible.inboundId);
            } catch {
              // No credentials or customer content in logs. Unknown delivery is not retried.
              this.logger.warn('Could not process preventive followup; case retained.');
            }
          }
          if (rows.data.length < 100) break;
        }
      }
      this.logger.log(`Preventive followup mode=${mode} candidates=${candidates}`);
    } catch {
      this.logger.warn('Preventive followup sweep failed; no automatic case closure.');
    } finally { this.running = false; }
  }

  private async inspect(companyId: string, channel: Channel, id: string) {
    const db = this.supabase.getClient(), t = tables(channel);
    const cols = channel === 'whatsapp' ? 'customer_phone,context' : 'external_customer_id,agent_context,channel';
    const session = await db.from(t.sessions)
      .select('id,company_id,attention_status,assigned_to_user_id,assigned_to_name,taken_at,updated_at,last_message_at,pending_count,pending_since,'+cols)
      .eq('company_id',companyId).eq('id',id).maybeSingle();
    if (session.error) throw session.error;
    const row = session.data as any;
    if (!row || !row.updated_at || !row.last_message_at || (channel !== 'whatsapp' && row.channel !== channel)) return null;
    const recipient = channel === 'whatsapp' ? row.customer_phone : row.external_customer_id;
    const context = (channel === 'whatsapp' ? row.context : row.agent_context) || {};
    if (typeof recipient !== 'string' || !recipient || recipient.startsWith('__') || context.internal_test || context.read_only_automation) return null;
    const read = (author?: string) => {
      let query = db.from(t.messages).select('id,created_at,author_type,message').eq('company_id',companyId).eq('session_id',id);
      if (author) query = query.eq('author_type',author);
      return query.order('created_at',{ascending:false}).order('id',{ascending:false}).limit(1).maybeSingle();
    };
    const [latest,inbound,advisor] = await Promise.all([read(),read('customer'),read('advisor')]);
    if (latest.error || inbound.error || advisor.error) throw new Error('Unable to confirm message history');
    if (!inbound.data?.id || !latest.data) return null;
    const decision = preventiveFollowup({
      status:row.attention_status,lastInboundAt:inbound.data.created_at,lastAdvisorAt:advisor.data?.created_at || null,
      takenAt:row.taken_at,now:Date.now(),latestAuthor:latest.data.author_type,
      latestSource:isFollowupText(latest.data.message)?'preventive_followup':null,
      pendingHandoff:/^(pending|waiting)/.test(String(context.handoff?.status || '')),
      assigned:!!(row.assigned_to_user_id||row.assigned_to_name),
    });
    return decision ? {row,recipient,inboundId:String(inbound.data.id),inboundAt:inbound.data.created_at,decision} : null;
  }

  private async deliver(companyId: string, channel: Channel, id: string, inboundId: string) {
    const db = this.supabase.getClient(),t = tables(channel);
    // Unique claim on actual inbound id, not a clock bucket: an uncertain
    // attempt must never trigger an automatic duplicate, even across replicas.
    const claim = await db.from(KEY).insert({
      company_id:companyId,channel,session_id:id,inbound_id:inboundId,status:'claimed',
    }).select('id').single();
    if (claim.error) {
      if (claim.error.code === '23505') return;
      throw claim.error;
    }
    const attemptId=claim.data.id;
    const mark = async (status:string, providerId?:string) => {
      const result=await db.from(KEY).update({status,provider_message_id:providerId || null,updated_at:new Date().toISOString()}).eq('id',attemptId).eq('company_id',companyId);
      if(result.error) throw result.error;
    };
    // A customer/advisor may have replied while the initial scan was running.
    const current=await this.inspect(companyId,channel,id);
    if (!current || current.inboundId!==inboundId) { await mark('cancelled'); return; }
    const cfg = await db.from('company_settings').select('settings').eq('company_id',companyId).maybeSingle();
    if (cfg.error || activeTemporaryAutoReply(cfg.data?.settings || {})) { await mark('cancelled'); return; }
    if(Date.now()-Date.parse(current.inboundAt)>=24*H-60_000){await mark('cancelled');return;}
    let providerId: string, historyText = FOLLOWUP_TEXT;
    try {
      if (channel === 'whatsapp') {
        const sent = await this.whatsapp.sendPreventiveCheckIn(companyId,current.recipient);
        providerId = sent.messageId;
        historyText = sent.historyText;
      } else {
        providerId = await this.social.sendPreventiveFollowup({companyId,channel,recipientId:current.recipient,text:FOLLOWUP_TEXT});
      }
      if(!providerId) throw new Error('No provider id');
    } catch { await mark('uncertain'); return; }
    // Provider accepted the message; never retry on persistence failure.
    await mark('sent',providerId);
    const now=new Date().toISOString();
    if(channel==='whatsapp'){
      await this.memory.saveMessage({companyId,sessionId:id,customerPhone:current.recipient,message:historyText,sender:'assistant',authorType:'ai',providerMessageId:providerId,messageSource:'preventive_followup'});
    } else {
      const saved=await db.from(t.messages).insert({company_id:companyId,session_id:id,channel,external_customer_id:current.recipient,provider_message_id:providerId,sender:'assistant',author_type:'assistant',message_type:'text',message:FOLLOWUP_TEXT,created_at:now});
      if(saved.error) throw saved.error;
    }
    // Keep an unanswered case visible. Do not change a newer advisor transfer
    // or a customer message received while the provider request was in flight.
    const patch:Record<string,unknown>={last_message_at:now,updated_at:now,pending_count:Math.max(1,Number(current.row.pending_count)||0),pending_since:current.row.pending_since||current.inboundAt};
    if(current.decision==='return_to_ai'){
      Object.assign(patch,{attention_status:'ai',assigned_to_user_id:null,assigned_to_name:null,taken_at:null,closed_at:null});
    }
    const updated=await db.from(t.sessions).update(patch).eq('id',id).eq('company_id',companyId)
      .eq('attention_status',current.row.attention_status).eq('updated_at',current.row.updated_at).eq('last_message_at',current.row.last_message_at).select('id');
    if(updated.error) throw updated.error;
    if(!updated.data?.length) this.logger.warn('Preventive followup delivered but newer session state was preserved.');
  }
}
