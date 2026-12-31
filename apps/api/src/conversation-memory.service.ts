import { FollowupReply, isCurrentFollowupReply } from './preventive-followup-policy';
import { readQueueSettings } from './inbox-queue';
import { formatConfiguredSupportHours, type SupportHoursRow } from './support-hours-message';
import {
  readHandoffNotices,
  type HandoffNoticeTemplates,
} from './handoff-notices';
import OpenAI from 'openai';
import { qualifiesForStaleAiReview, pickStaleReviewAction, type StaleReviewDecision } from './stale-human-ai-rules';
import { canArchiveAnsweredHumanChat } from './social-inbox-rules';
import { Injectable } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { SupabaseService } from './supabase.service';
import { PushNotificationService } from './push-notification.service';
import { ConversationEventsService } from './conversation-events.service';

type JsonObject = Record<string, unknown>;

export type AttentionStatus = 'ai' | 'waiting' | 'human' | 'closed';

export type ActiveServiceArea = {
  id: string;
  name: string;
  description: string;
  areaType: 'sales' | 'service' | null;
};

const SESSION_FIELDS = [
  'id',
  'company_id',
  'customer_phone',
  'stage',
  'context',
  'last_message_at',
  'pending_count',
  'pending_since',
  'attention_status',
  'assigned_to_user_id',
  'assigned_to_name',
  'taken_at',
  'closed_at',
].join(', ');

// PostgREST embeds the last inbound message per session, using the existing
// session_id/created_at index. Outbound sends never restart the service window.
const INBOX_SESSION_FIELDS = SESSION_FIELDS +
  ', last_customer:conversations!conversations_session_id_fkey(created_at)';

export type CompanyProfile = {
  id: string;
  slug: string;
  name: string;
  assistantName: string | null;
  aiInstructions: string;
  settings: JsonObject;
};

export type ConversationSession = {
  id: string;
  companyId: string;
  customerPhone: string;
  stage: string;
  context: JsonObject;
  lastMessageAt: string;
  lastCustomerMessageAt?: string | null;
  pendingCount: number;
  pendingSince: string | null;
  attentionStatus: AttentionStatus;
  assignedToUserId: string | null;
  assignedToName: string | null;
  takenAt: string | null;
  closedAt: string | null;
};

export type InboxMessage = {
  id: string | null;
  sessionId: string;
  message: string;
  sender: string;
  authorType: 'customer' | 'ai' | 'advisor';
  messageType: 'text' | 'audio' | 'image' | 'video' | 'document' | 'location';
  messageMetadata: JsonObject | null;
  mediaMimeType: string | null;
  mediaStoragePath: string | null;
  mediaVoice: boolean;
  providerMessageId: string | null;
  deliveryStatus?: string | null;
  providerError?: string | null;
  replyToProviderMessageId: string | null;
  replyToMessage: string | null;
  messageSource: string | null;
  sourceName: string | null;
  createdAt: string | null;
};

export type InboxConversation = {
  company: {
    id: string;
    slug: string;
    name: string;
  };
  session: ConversationSession;
  contact: ContactRecord | null;
  messages: InboxMessage[];
};

export type InboxSessionSummary = ConversationSession & {
  lastMessage: InboxMessage | null;
};


export type ContactRecord = {
  id: string;
  companyId: string;
  phone: string;
  displayName: string | null;
  primaryChannel: 'whatsapp' | 'instagram' | 'messenger' | 'manual';
  tags: string[];
  notes: string;
  firstSeenAt: string | null;
  lastActivityAt: string | null;
};

export type ClientSummary = {
  customerPhone: string;
  contact: ContactRecord | null;
  firstMessageAt: string | null;
  lastMessageAt: string;
  attentionStatus: AttentionStatus;
  assignedToUserId: string | null;
  assignedToName: string | null;
  totalMessages: number;
  lastMessage: InboxMessage | null;
};

export type ClientProfile = {
  company: {
    id: string;
    slug: string;
    name: string;
  };
  client: ClientSummary;
  session: ConversationSession;
  messages: InboxMessage[];
};

type SaveMessageInput = {
  companyId: string;
  sessionId: string;
  customerPhone: string;
  message: string;
  sender: 'customer' | 'assistant';
  authorType?: 'customer' | 'ai' | 'advisor';
  aiResponse?: string | null;
  providerMessageId?: string | null;
  replyToProviderMessageId?: string | null;
  replyToMessage?: string | null;
  messageSource?: string | null;
  sourceName?: string | null;
  messageType?: 'text' | 'audio' | 'image' | 'video' | 'document' | 'location';
  messageMetadata?: JsonObject | null;
  mediaId?: string | null;
  mediaMimeType?: string | null;
  mediaStoragePath?: string | null;
  mediaFilename?: string | null;
  mediaVoice?: boolean;
};

@Injectable()
export class ConversationMemoryService {
  private staleHumanReviewInProgress = false;
  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly pushNotificationService: PushNotificationService,
    private readonly conversationEventsService: ConversationEventsService,
  ) {}

  async getCompanyProfile(companySlug: string): Promise<CompanyProfile> {
    const slug = companySlug.trim().toLowerCase();

    if (!slug) {
      throw new Error('Falta el identificador de la empresa.');
    }

    const client = this.supabaseService.getClient();

    const { data: company, error: companyError } = await client
      .from('companies')
      .select('id, slug, name, status')
      .eq('slug', slug)
      .eq('status', 'active')
      .maybeSingle();

    if (companyError) {
      throw new Error(
        `No se pudo consultar la empresa: ${companyError.message}`,
      );
    }

    if (!company) {
      throw new Error(`No existe una empresa activa con slug "${slug}".`);
    }

    return this.getCompanyProfileById(company.id);
  }

  async getCompanyProfileById(companyId: string): Promise<CompanyProfile> {
    const id = companyId.trim();

    if (!id) {
      throw new Error('Falta el identificador de la empresa.');
    }

    const client = this.supabaseService.getClient();

    const { data: company, error: companyError } = await client
      .from('companies')
      .select('id, slug, name, status')
      .eq('id', id)
      .eq('status', 'active')
      .maybeSingle();

    if (companyError) {
      throw new Error(
        `No se pudo consultar la empresa: ${companyError.message}`,
      );
    }

    if (!company) {
      throw new Error('No existe una empresa activa con ese identificador.');
    }

    const { data: companySettings, error: settingsError } = await client
      .from('company_settings')
      .select('assistant_name, ai_instructions, settings')
      .eq('company_id', company.id)
      .maybeSingle();

    if (settingsError) {
      throw new Error(
        `No se pudo consultar la configuración: ${settingsError.message}`,
      );
    }

    return {
      id: company.id,
      slug: company.slug,
      name: company.name,
      assistantName: companySettings?.assistant_name ?? null,
      aiInstructions: companySettings?.ai_instructions ?? '',
      settings: this.toJsonObject(companySettings?.settings),
    };
  }

  async updateCompanyAiSettings(
    companySlug: string,
    input: {
      assistantName?: string;
      tone?: string;
      aiInstructions?: string;
      commercialFlow?: unknown;
      knowledgeBase?: unknown;
      cartRecovery?: unknown;
      shippingTracking?: unknown;
      closingOffers?: unknown;
      inboxQueue?: unknown;
    },
  ): Promise<CompanyProfile> {
    const profile = await this.getCompanyProfile(companySlug);
    const nextSettings: JsonObject = { ...profile.settings };
    if(input.inboxQueue!==undefined) nextSettings.inbox_queue=readQueueSettings(input.inboxQueue);

    if (input.tone !== undefined) {
      const tone = input.tone.trim();

      if (tone) {
        nextSettings.ai_tone = tone;
      } else {
        delete nextSettings.ai_tone;
      }
    }

    if (input.commercialFlow !== undefined) {
      const commercialFlow = this.normalizeCommercialFlow(
        input.commercialFlow,
      );

      if (Object.keys(commercialFlow).length) {
        nextSettings.commercial_flow = commercialFlow;
      } else {
        delete nextSettings.commercial_flow;
      }
    }

    if (input.knowledgeBase !== undefined) {
      const knowledgeBase = this.normalizeKnowledgeBase(
        input.knowledgeBase,
      );

      if (Object.keys(knowledgeBase).length) {
        nextSettings.knowledge_base = knowledgeBase;
      } else {
        delete nextSettings.knowledge_base;
      }
    }

    if (input.cartRecovery !== undefined) {
      const cartRecovery = this.normalizeCartRecovery(
        input.cartRecovery,
      );

      if (Object.keys(cartRecovery).length) {
        nextSettings.cart_recovery = cartRecovery;
      } else {
        delete nextSettings.cart_recovery;
      }

      delete nextSettings.cart_recovery_default_country_code;
      delete nextSettings.cart_recovery_reply_context_hours;
      delete nextSettings.cart_recovery_test_mode;
      delete nextSettings.cart_recovery_test_phones;
      delete nextSettings.cart_recovery_fallback_message;
    }

    if (input.shippingTracking !== undefined) {
      const shippingTracking = this.toJsonObject(input.shippingTracking);

      if (Object.keys(shippingTracking).length) {
        nextSettings.shipping_tracking = shippingTracking;
      } else {
        delete nextSettings.shipping_tracking;
      }
    }

    if (input.closingOffers !== undefined) {
      const closingOffers = this.normalizeClosingOffers(input.closingOffers);

      if (Object.keys(closingOffers).length) {
        nextSettings.closing_offers = closingOffers;
      } else {
        delete nextSettings.closing_offers;
      }
    }

    const assistantName =
      input.assistantName === undefined
        ? profile.assistantName
        : input.assistantName.trim() || null;

    const aiInstructions =
      input.aiInstructions === undefined
        ? profile.aiInstructions
        : input.aiInstructions.trim();

    const { error } = await this.supabaseService
      .getClient()
      .from('company_settings')
      .upsert(
        {
          company_id: profile.id,
          assistant_name: assistantName,
          ai_instructions: aiInstructions,
          settings: nextSettings,
        },
        { onConflict: 'company_id' },
      );

    if (error) {
      throw new Error(
        `No se pudo guardar la configuración de IA: ${error.message}`,
      );
    }

    return this.getCompanyProfileById(profile.id);
  }

  async getOrCreateSession(
    companySlug: string,
    customerPhone: string,
  ): Promise<ConversationSession> {
    const profile = await this.getCompanyProfile(companySlug);

    return this.getOrCreateSessionByCompanyId(profile.id, customerPhone);
  }

  async createManualContact(
    companySlug: string,
    input: {
      phone: string;
      displayName?: string;
      tags?: string[];
      notes?: string;
    },
  ): Promise<{
    company: { id: string; slug: string; name: string };
    contact: ContactRecord;
    session: ConversationSession;
  }> {
    const profile = await this.getCompanyProfile(companySlug);
    const phone = this.normalizePhone(input.phone);

    if (!phone) {
      throw new Error('Escribe un número de teléfono válido.');
    }

    const now = new Date().toISOString();
    const contact = await this.upsertContact(profile.id, {
      phone,
      displayName: input.displayName,
      primaryChannel: 'manual',
      tags: input.tags,
      notes: input.notes,
      firstSeenAt: now,
      lastActivityAt: now,
    });

    let session = await this.getOrCreateSessionByCompanyId(
      profile.id,
      phone,
    );

    const { count: messageCount, error: messageCountError } =
      await this.supabaseService
        .getClient()
        .from('conversations')
        .select('id', { count: 'exact', head: true })
        .eq('session_id', session.id);

    if (messageCountError) {
      throw new Error(
        `No se pudo preparar la conversación del contacto: ${messageCountError.message}`,
      );
    }

    if ((messageCount ?? 0) === 0) {
      session = await this.updateAttention(session.id, {
        attention_status: 'waiting',
        assigned_to_user_id: null,
        assigned_to_name: null,
        taken_at: null,
        closed_at: null,
        context: {
          ...session.context,
          manual_contact: true,
          manual_contact_created_at: now,
        },
      });
    }

    return {
      company: { id: profile.id, slug: profile.slug, name: profile.name },
      contact,
      session,
    };
  }

  async updateContact(
    companySlug: string,
    phoneInput: string,
    input: {
      displayName?: string;
      tags?: string[];
      notes?: string;
    },
  ): Promise<ContactRecord> {
    const profile = await this.getCompanyProfile(companySlug);
    const phone = this.normalizePhone(phoneInput);

    if (!phone) {
      throw new Error('Falta el teléfono del contacto.');
    }

    return this.upsertContact(profile.id, {
      phone,
      displayName: input.displayName,
      tags: input.tags,
      notes: input.notes,
    });
  }

  async getOrCreateSessionByCompanyId(
    companyId: string,
    customerPhone: string,
  ): Promise<ConversationSession> {
    const id = companyId.trim();
    const phone = this.normalizePhone(customerPhone);

    if (!id) {
      throw new Error('Falta el identificador de la empresa.');
    }

    if (!phone) {
      throw new Error('Falta el número de teléfono del cliente.');
    }

    const client = this.supabaseService.getClient();

    const localPhone =
      phone.length > 10 ? phone.slice(-10) : phone;

    const phoneCandidates = Array.from(
      new Set(
        [
          phone,
          `+${phone}`,
          localPhone,
          `+${localPhone}`,
        ].filter(Boolean),
      ),
    );

    const { data: existingSessions, error: existingError } = await client
      .from('conversation_sessions')
      .select(SESSION_FIELDS)
      .eq('company_id', id)
      .in('customer_phone', phoneCandidates)
      .order('last_message_at', { ascending: false })
      .limit(20);

    if (existingError) {
      throw new Error(
        `No se pudo consultar la sesión: ${existingError.message}`,
      );
    }

    const matchingSessions = (existingSessions ?? []) as unknown as Array<
      Record<string, unknown>
    >;

    const matchingPhoneSessions = matchingSessions
      .filter((row) => {
        if (typeof row.customer_phone !== 'string') {
          return false;
        }

        const normalized = this.normalizePhone(row.customer_phone);

        return (
          normalized === phone ||
          normalized.slice(-10) === localPhone
        );
      })
      .sort((left, right) => {
        const priority = (row: Record<string, unknown>) => {
          const status =
            typeof row.attention_status === 'string'
              ? row.attention_status
              : '';

          if (status === 'human') return 4;
          if (status === 'waiting') return 3;
          if (status === 'ai') return 2;
          if (status === 'closed') return 1;

          return 0;
        };

        const priorityDifference =
          priority(right) - priority(left);

        if (priorityDifference !== 0) {
          return priorityDifference;
        }

        const rightDate =
          typeof right.last_message_at === 'string'
            ? new Date(right.last_message_at).getTime()
            : 0;

        const leftDate =
          typeof left.last_message_at === 'string'
            ? new Date(left.last_message_at).getTime()
            : 0;

        return rightDate - leftDate;
      });

    const existingSession =
      matchingPhoneSessions[0] ?? null;

    if (matchingSessions.length > 1) {
      console.warn(
        `[ChatPro][duplicate-phone-sessions] company=${id} phone=${phone} sessions=${matchingSessions
          .map((row) => String(row.id ?? ''))
          .filter(Boolean)
          .join(',')}`,
      );
    }

    if (existingSession) {
      let sessionRow: Record<string, unknown> = existingSession;

      if (
        typeof existingSession.customer_phone === 'string' &&
        existingSession.customer_phone !== phone
      ) {
        const { data: normalizedSession, error: normalizeSessionError } =
          await client
            .from('conversation_sessions')
            .update({
              customer_phone: phone,
              updated_at: new Date().toISOString(),
            })
            .eq('id', String(existingSession.id))
            .eq('company_id', id)
            .select(SESSION_FIELDS)
            .single();

        if (normalizeSessionError) {
          console.error(
            `No se pudo normalizar el teléfono de la sesión ${String(existingSession.id)}:`,
            normalizeSessionError,
          );
        } else if (normalizedSession) {
          sessionRow = normalizedSession as unknown as Record<string, unknown>;
        }
      }

      await this.upsertContact(id, {
        phone,
        primaryChannel: 'whatsapp',
        lastActivityAt: new Date().toISOString(),
      });

      return this.toSession(sessionRow);
    }

    const now = new Date().toISOString();

    const { data: createdSession, error: createError } = await client
      .from('conversation_sessions')
      .insert({
        company_id: id,
        customer_phone: phone,
        stage: 'main',
        context: {},
        attention_status: 'ai',
        last_message_at: now,
        updated_at: now,
      })
      .select(SESSION_FIELDS)
      .single();

    if (createError || !createdSession) {
      throw new Error(
        `No se pudo crear la sesión: ${
          createError?.message ?? 'respuesta vacía'
        }`,
      );
    }

    await this.upsertContact(id, {
      phone,
      primaryChannel: 'whatsapp',
      firstSeenAt: now,
      lastActivityAt: now,
    });

    return this.toSession(createdSession);
  }

  async getSessionById(sessionId: string): Promise<ConversationSession> {
    const id = sessionId.trim();

    if (!id) {
      throw new Error('Falta el identificador de la sesión.');
    }

    const { data, error } = await this.supabaseService
      .getClient()
      .from('conversation_sessions')
      .select(SESSION_FIELDS)
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(`No se pudo consultar la sesión: ${error.message}`);
    }

    if (!data) {
      throw new Error('No existe la sesión solicitada.');
    }

    return this.toSession(data);
  }

  async updateSession(
    sessionId: string,
    changes: {
      stage?: string;
      context?: JsonObject;
    },
  ): Promise<ConversationSession> {
    const now = new Date().toISOString();

    const updateData: {
      stage?: string;
      context?: JsonObject;
      last_message_at: string;
      updated_at: string;
    } = {
      last_message_at: now,
      updated_at: now,
    };

    if (changes.stage !== undefined) {
      updateData.stage = changes.stage;
    }

    if (changes.context !== undefined) {
      updateData.context = changes.context;
    }

    const { data, error } = await this.supabaseService
      .getClient()
      .from('conversation_sessions')
      .update(updateData)
      .eq('id', sessionId)
      .select(SESSION_FIELDS)
      .single();

    if (error || !data) {
      throw new Error(
        `No se pudo actualizar la sesión: ${
          error?.message ?? 'respuesta vacía'
        }`,
      );
    }

    return this.toSession(data);
  }

  async touchSession(sessionId: string): Promise<void> {
    const now = new Date().toISOString();

    const { error } = await this.supabaseService
      .getClient()
      .from('conversation_sessions')
      .update({
        last_message_at: now,
        updated_at: now,
      })
      .eq('id', sessionId);

    if (error) {
      throw new Error(
        `No se pudo actualizar la actividad de la sesión: ${error.message}`,
      );
    }

    try {
      const session = await this.getSessionById(sessionId);
      await this.upsertContact(session.companyId, {
        phone: session.customerPhone,
        primaryChannel: 'whatsapp',
        lastActivityAt: now,
      });
    } catch (contactError) {
      console.error('No se pudo sincronizar la actividad del contacto:', contactError);
    }
  }

  async getDefaultServiceArea(
    companyId: string,
  ): Promise<ActiveServiceArea | null> {
    const id = companyId.trim();

    if (!id) {
      return null;
    }

    const { data, error } = await this.supabaseService
      .getClient()
      .from('service_areas')
      .select('id, name, description, area_type')
      .eq('company_id', id)
      .eq('is_active', true)
      .eq('is_default', true)
      .order('created_at')
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `No se pudo consultar el área predeterminada: ${error.message}`,
      );
    }

    if (!data || typeof data.id !== 'string' || typeof data.name !== 'string') {
      return null;
    }

    return {
      id: data.id,
      name: data.name.trim(),
      description:
        typeof data.description === 'string' ? data.description.trim() : '',
      areaType:
        data.area_type === 'sales' || data.area_type === 'service'
          ? data.area_type
          : null,
    };
  }

  async listActiveServiceAreas(
    companyId: string,
  ): Promise<ActiveServiceArea[]> {
    const id = companyId.trim();

    if (!id) {
      return [];
    }

    const { data, error } = await this.supabaseService
      .getClient()
      .from('service_areas')
      .select('id, name, description, area_type')
      .eq('company_id', id)
      .eq('is_active', true)
      .order('created_at');

    if (error) {
      throw new Error(`No se pudieron consultar las áreas de atención: ${error.message}`);
    }

    return (data ?? []).map((area: any) => ({
      id: String(area.id),
      name: typeof area.name === 'string' ? area.name.trim() : '',
      description:
        typeof area.description === 'string' ? area.description.trim() : '',
      areaType:
        area.area_type === 'sales' || area.area_type === 'service'
          ? area.area_type
          : null,
    })).filter((area) => area.id && area.name);
  }

  async requestHumanAttention(
    sessionId: string,
    handoff: { reason?: string; summary?: string } = {},
  ): Promise<ConversationSession> {
    const session = await this.getSessionById(sessionId);
    if (session.attentionStatus === 'human') {
      // A delayed AI handoff cannot remove a human who already took the chat.
      return session;
    }
    const selectedArea = this.readSelectedServiceArea(session.context);
    const area =
      selectedArea ??
      await this.getDefaultServiceArea(session.companyId);
    const handoffReason = this.compactHandoffText(
      handoff.reason,
      'Requiere atención de un asesor.',
      160,
    );
    const handoffSummary = this.compactHandoffText(
      handoff.summary,
      'Revisa el último mensaje del cliente y continúa la atención.',
      180,
    );
    const supportHoursLabel = await this.loadConfiguredSupportHoursLabel(session.companyId);
    const handoffNotices = await this.loadCompanyHandoffNotices(session.companyId);
    await this.conversationEventsService.record({
      companyId: session.companyId,
      sessionId: session.id,
      customerPhone: session.customerPhone,
      eventType: 'human_handoff_requested',
      eventSource: 'ai',
      serviceAreaId: area?.id ?? null,
      serviceAreaName: area?.name ?? null,
      metadata: {
        reason: handoffReason,
        summary: handoffSummary,
      },
    });

    const nextContext: JsonObject = {
      ...session.context,
      ...(area && !selectedArea
        ? {
            service_area: {
              id: area.id,
              name: area.name,
              areaType: area.areaType,
              selected_at: new Date().toISOString(),
              selected_automatically: true,
            },
          }
        : {}),
      handoff: {
        reason: handoffReason,
        summary: handoffSummary,
        created_at: new Date().toISOString(),
        area_id: area?.id ?? null,
        area_name: area?.name ?? null,
        status: 'pending',
        support_hours_label: supportHoursLabel,
        messages: handoffNotices,
      },
    };

    if (!area) {
      await this.saveHandoffStatus(sessionId, nextContext, 'waiting_no_area');
      return this.updateAttention(sessionId, {
        attention_status: 'waiting',
        assigned_to_user_id: null,
        assigned_to_name: null,
        taken_at: null,
        closed_at: null,
      }, true);
    }

    const canRoute = await this.isHumanAttentionOpen(session.companyId);

    if (!canRoute) {
      await this.saveHandoffStatus(sessionId, nextContext, 'waiting_outside_hours');
      return this.updateAttention(sessionId, {
        attention_status: 'waiting',
        assigned_to_user_id: null,
        assigned_to_name: null,
        taken_at: null,
        closed_at: null,
      }, true);
    }

    const advisor = await this.findAvailableAdvisorForArea(
      session.companyId,
      area.id,
    );

    if (!advisor) {
      await this.saveHandoffStatus(sessionId, nextContext, 'waiting_no_advisor');
      return this.updateAttention(sessionId, {
        attention_status: 'waiting',
        assigned_to_user_id: null,
        assigned_to_name: null,
        taken_at: null,
        closed_at: null,
      }, true);
    }

    await this.saveHandoffStatus(sessionId, nextContext, 'assigned');

    const claimClient=this.supabaseService.getClient();
    if(typeof claimClient.rpc==='function'){
      const {data,error}=await claimClient.rpc('mw1_claim_specific',{p_company:session.companyId,p_user:advisor.userId,p_name:advisor.fullName,p_session:session.id,p_channel:'whatsapp',p_expected:session.attentionStatus,p_owner:session.assignedToUserId});
      if(error||data!==true){
        const current=await this.getSessionById(session.id);
        if(current.attentionStatus==='human'||current.attentionStatus==='closed')return current;
        await this.saveHandoffStatus(sessionId,nextContext,'waiting_no_advisor');
        return this.updateAttention(sessionId,{attention_status:'waiting',assigned_to_user_id:null,assigned_to_name:null,taken_at:null,closed_at:null},true);
      }
      const confirmed=await this.getSessionById(session.id);
      await this.recordQueueAssignment(session.companyId,session.id,'whatsapp',advisor);
      // Preserve unresolved handoff and its unread indicator.
      return this.updateAttention(confirmed.id,{attention_status:'human'},true);
    }

    await this.conversationEventsService.record({
      companyId: session.companyId,
      sessionId: session.id,
      customerPhone: session.customerPhone,
      eventType: 'human_handoff_assigned',
      eventSource: 'system',
      advisorUserId: advisor.userId,
      advisorName: advisor.fullName,
      serviceAreaId: area.id,
      serviceAreaName: area.name,
    });

    return this.updateAttention(sessionId, {
      attention_status: 'human',
      assigned_to_user_id: advisor.userId,
      assigned_to_name: advisor.fullName,
      taken_at: new Date().toISOString(),
      closed_at: null,
    }, true);
  }

  async assignWaitingSessionsToAdvisor(
    companyId: string,
    advisor: { userId: string; fullName: string },
    limit = 100,
  ): Promise<number> {
    if (
      !companyId.trim() ||
      !advisor.userId.trim() ||
      !advisor.fullName.trim()
    ) {
      return 0;
    }

    if (!(await this.isHumanAttentionOpen(companyId))) {
      return 0;
    }

    const client = this.supabaseService.getClient();
    // A stale presence or an inactive/readonly membership cannot receive work.
    const [presence,membership]=await Promise.all([
      client.from('advisor_availability').select('user_id').eq('company_id',companyId).eq('user_id',advisor.userId).eq('status','available').gte('last_seen_at',this.advisorPresenceCutoffIso()).maybeSingle(),
      client.from('company_memberships').select('role_id').eq('company_id',companyId).eq('user_id',advisor.userId).eq('active',true).maybeSingle(),
    ]);
    if(presence.error||membership.error||!presence.data||!membership.data?.role_id)return 0;
    const [role,links]=await Promise.all([
      client.from('app_roles').select('key').eq('id',membership.data.role_id).maybeSingle(),
      client.from('app_role_permissions').select('permission_id').eq('role_id',membership.data.role_id),
    ]);
    if(role.error||links.error)return 0;
    if(!['owner','admin'].includes(String(role.data?.key))){
      const ids=(links.data??[]).map((x:any)=>x.permission_id);
      if(!ids.length)return 0;
      const perm=await client.from('app_permissions').select('key').in('id',ids).eq('key','inbox.reply').maybeSingle();
      if(perm.error||!perm.data)return 0;
    }
    const max = Math.min(
      Math.max(Math.trunc(limit) || 100, 1),
      100,
    );
    const {data:capacity,error:capacityError}=await client.rpc('mw1_capacity',{p_company:companyId,p_user:advisor.userId});
    if(capacityError||capacity!==true)return 0;
    const profile=await this.getCompanyProfileById(companyId);
    const config=readQueueSettings(profile.settings.inbox_queue);
    const {data:ranked,error:rankedError}=await client.rpc('mw1_inbox_queue_candidates',{p_company:companyId,p_mode:config.mode,p_expiry:config.prioritizeExpiry});
    if(rankedError||!Array.isArray(ranked))return 0;
    // Do not limit the queue to the first 100 regardless of area.
    const ordered=ranked.filter((r:any)=>r.attention_status==='waiting').slice(0,500);
    const waIds=ordered.filter((r:any)=>r.channel==='whatsapp').map((r:any)=>r.session_id);
    const socialIds=ordered.filter((r:any)=>r.channel!=='whatsapp').map((r:any)=>r.session_id);
    const [waResult,socialResult]=await Promise.all([
      waIds.length?client.from('conversation_sessions').select('id,context').eq('company_id',companyId).in('id',waIds).eq('attention_status','waiting').is('assigned_to_user_id',null):Promise.resolve({data:[],error:null}),
      socialIds.length?client.from('social_conversation_sessions').select('id,agent_context,channel').eq('company_id',companyId).in('id',socialIds).eq('attention_status','waiting').is('assigned_to_user_id',null):Promise.resolve({data:[],error:null}),
    ]);
    if(waResult.error||socialResult.error)throw new Error('No se pudo consultar la cola de la empresa.');
    const waitingRows=[...(waResult.data??[]).map((r:any)=>({...r,channel:'whatsapp'})),...(socialResult.data??[]).map((r:any)=>({...r,context:r.agent_context}))].sort((a,b)=>ordered.findIndex((r:any)=>r.session_id===a.id)-ordered.findIndex((r:any)=>r.session_id===b.id));

    const areaResult=await client.from('advisor_service_areas').select('area_id,service_areas!inner(id,name,area_type,is_active)').eq('company_id',companyId).eq('user_id',advisor.userId);
    if(areaResult.error)return 0;
    const eligibleAreas=(areaResult.data??[]).flatMap((row:any)=>{
      const a=Array.isArray(row.service_areas)?row.service_areas[0]:row.service_areas;
      return a?.is_active&&a.id&&a.name?[{id:String(a.id),name:String(a.name),areaType:a.area_type==='sales'||a.area_type==='service'?a.area_type:null}]:[];
    });
    if(!eligibleAreas.length)return 0;
    let assigned = 0;

    for (const row of waitingRows ?? []) {
      if(assigned>=max)break;
      const context =
        row.context &&
        typeof row.context === 'object' &&
        !Array.isArray(row.context)
          ? row.context as JsonObject
          : {};
      if(context.mw1_requeue_by===advisor.userId && Date.now()-Date.parse(String(context.mw1_requeue_at))<5*60_000)continue;
      const selectedArea=this.readSelectedServiceArea(context);
      const category=String(context.conversation_category??'');
      const matches=selectedArea?eligibleAreas.filter(a=>a.id===selectedArea.id):category==='sales'||category==='service'?eligibleAreas.filter(a=>a.areaType===category):eligibleAreas;
      const area=matches.length===1?matches[0]:null;
      if(!area)continue;

      const selectedAdvisor = {
        userId: advisor.userId.trim(),
        fullName: advisor.fullName.trim(),
      };

      const now = new Date().toISOString();
      const handoff =
        context.handoff &&
        typeof context.handoff === 'object' &&
        !Array.isArray(context.handoff)
          ? context.handoff as JsonObject
          : {};
      const existingArea =
        this.readSelectedServiceArea(context);

      const nextContext: JsonObject = {
        ...context,
        ...(existingArea
          ? {}
          : {
              service_area: {
                id: area.id,
                name: area.name,
                areaType: area.areaType,
              },
            }),
        handoff: {
          ...handoff,
          status: 'assigned',
          assigned_at: now,
          assigned_to_name: selectedAdvisor.fullName,
        },
      };

      const {data:updated,error:updateError}=await client.rpc('mw1_claim_specific',{p_company:companyId,p_user:selectedAdvisor.userId,p_name:selectedAdvisor.fullName,p_session:row.id,p_channel:row.channel,p_expected:'waiting',p_owner:null,p_context:nextContext});
      if(updateError) throw new Error('No se pudo asignar una conversación pendiente: '+updateError.message);
      if(!updated) {
        const {data:room,error}=await client.rpc('mw1_capacity',{p_company:companyId,p_user:selectedAdvisor.userId});
        if(error||room!==true) break;
        continue;
      }
      if(updated===true) {
        if(row.channel!=='whatsapp'){await this.recordQueueAssignment(companyId,row.id,row.channel,selectedAdvisor);assigned+=1;continue;}
        const assignedSession = await this.getSessionById(row.id);

        await this.conversationEventsService.record({
          companyId,
          sessionId: row.id,
          customerPhone: assignedSession.customerPhone,
          eventType: 'human_handoff_assigned',
          eventSource: 'system',
          advisorUserId: selectedAdvisor.userId,
          advisorName: selectedAdvisor.fullName,
          serviceAreaId: area.id,
          serviceAreaName: area.name,
          metadata: {
            assignment_source: 'waiting_queue',
          },
        });

        assigned += 1;
      }
    }

    // Only fill remaining automatic capacity; never consume manual exceptions.
    while(assigned<max){
      const {data:room,error:roomError}=await client.rpc('mw1_capacity',{p_company:companyId,p_user:advisor.userId});
      if(roomError||room!==true)break;
      const {data:moved,error:moveError}=await client.rpc('mw1_rebalance_unanswered',{p_company:companyId,p_user:advisor.userId,p_name:advisor.fullName,p_cutoff:this.advisorPresenceCutoffIso(),p_mode:config.mode,p_expiry:config.prioritizeExpiry});
      if(moveError){console.warn('[MW1][queue] No se pudo redistribuir pendientes sin respuesta',moveError.message);break;}
      if(!moved?.[0]?.session_id)break;
      assigned+=1;
    }
    return assigned;
  }

  private async saveHandoffStatus(
    sessionId: string,
    context: JsonObject,
    status: 'assigned' | 'waiting_no_area' | 'waiting_outside_hours' | 'waiting_no_advisor',
  ): Promise<void> {
    const handoff =
      context.handoff && typeof context.handoff === 'object' && !Array.isArray(context.handoff)
        ? context.handoff as JsonObject
        : {};

    await this.updateSession(sessionId, {
      context: {
        ...context,
        handoff: {
          ...handoff,
          status,
        },
      },
    });
  }

  private readSelectedServiceArea(
    context: JsonObject,
  ): {
    id: string;
    name: string;
    areaType: 'sales' | 'service' | null;
  } | null {
    const raw = context.service_area;

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }

    const area = raw as JsonObject;
    const id = typeof area.id === 'string' ? area.id.trim() : '';
    const name = typeof area.name === 'string' ? area.name.trim() : '';
    const areaType =
      area.areaType === 'sales' || area.areaType === 'service'
        ? area.areaType
        : null;

    return id && name ? { id, name, areaType } : null;
  }

  async loadCompanyHandoffNotices(
    companyId: string,
  ): Promise<HandoffNoticeTemplates> {
    const client = this.supabaseService.getClient();
    const [companyResult, supportResult] = await Promise.all([
      client.from('company_settings')
        .select('settings')
        .eq('company_id', companyId).maybeSingle(),
      client.from('company_support_settings')
        .select('outside_hours_message')
        .eq('company_id', companyId).maybeSingle(),
    ]);
    if (companyResult.error || supportResult.error) {
      throw new Error(
        'No se pudo consultar los mensajes de atención de la empresa.',
      );
    }
    const companySettings = companyResult.data?.settings &&
      typeof companyResult.data.settings === 'object' &&
      !Array.isArray(companyResult.data.settings)
        ? companyResult.data.settings as JsonObject : {};
    const configuredMessages = companySettings.handoff_messages &&
      typeof companySettings.handoff_messages === 'object' &&
      !Array.isArray(companySettings.handoff_messages)
        ? companySettings.handoff_messages as JsonObject : {};
    return readHandoffNotices({
      ...configuredMessages,
      outsideHours: supportResult.data?.outside_hours_message,
    });
  }

  async loadConfiguredSupportHoursLabel(companyId: string): Promise<string> {
    try {
      const { data, error } = await this.supabaseService.getClient()
        .from('company_support_hours')
        .select('day_of_week, is_open, start_time, end_time')
        .eq('company_id', companyId)
        .order('day_of_week', { ascending: true });
      if (error) {
        console.error('[MW1][handoff] No se pudo consultar horario público:', error);
        return '';
      }
      return formatConfiguredSupportHours((data ?? []) as SupportHoursRow[]);
    } catch (error) {
      console.error('[MW1][handoff] No se pudo formatear el horario:', error);
      return '';
    }
  }

  async isHumanAttentionOpen(companyId: string): Promise<boolean> {
    const client = this.supabaseService.getClient();
    const { data: settings, error: settingsError } = await client
      .from('company_support_settings')
      .select('timezone, human_attention_enabled')
      .eq('company_id', companyId)
      .maybeSingle();

    if (settingsError) {
      throw new Error(
        `No se pudo consultar la configuración de atención: ${settingsError.message}`,
      );
    }

    if (settings?.human_attention_enabled === false) {
      return false;
    }

    const timezone =
      typeof settings?.timezone === 'string' && settings.timezone.trim()
        ? settings.timezone.trim()
        : 'UTC';

    const now = new Date();
    let parts: Intl.DateTimeFormatPart[];

    try {
      parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now);
    } catch {
      parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now);
    }

    const value = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value ?? '';

    const weekDayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };

    const dayOfWeek = weekDayMap[value('weekday')] ?? -1;
    const time = `${value('hour')}:${value('minute')}`;

    if (dayOfWeek < 0 || !/^\d{2}:\d{2}$/.test(time)) {
      return false;
    }

    const { data: day, error: dayError } = await client
      .from('company_support_hours')
      .select('is_open, start_time, end_time')
      .eq('company_id', companyId)
      .eq('day_of_week', dayOfWeek)
      .maybeSingle();

    if (dayError) {
      throw new Error(
        `No se pudo consultar el horario de atención: ${dayError.message}`,
      );
    }

    if (!day?.is_open || !day.start_time || !day.end_time) {
      return false;
    }

    const start = String(day.start_time).slice(0, 5);
    const end = String(day.end_time).slice(0, 5);

    return time >= start && time < end;
  }

  private advisorPresenceCutoffIso(): string {
    const configured =
      Number(process.env.CHATPRO_ADVISOR_PRESENCE_MAX_AGE_SECONDS);
    const seconds =
      Number.isFinite(configured) &&
      configured >= 90 &&
      configured <= 900
        ? Math.trunc(configured)
        : 180;

    return new Date(Date.now() - seconds * 1000).toISOString();
  }

  private async advisorCanReceiveArea(
    companyId: string,
    areaId: string,
    userId: string,
  ): Promise<boolean> {
    const cleanCompanyId = companyId.trim();
    const cleanAreaId = areaId.trim();
    const cleanUserId = userId.trim();

    if (!cleanCompanyId || !cleanAreaId || !cleanUserId) {
      return false;
    }

    const client = this.supabaseService.getClient();

    const [
      { data: assignment, error: assignmentError },
      { data: membership, error: membershipError },
    ] = await Promise.all([
      client
        .from('advisor_service_areas')
        .select('user_id')
        .eq('company_id', cleanCompanyId)
        .eq('area_id', cleanAreaId)
        .eq('user_id', cleanUserId)
        .maybeSingle(),
      client
        .from('company_memberships')
        .select('user_id')
        .eq('company_id', cleanCompanyId)
        .eq('user_id', cleanUserId)
        .eq('active', true)
        .maybeSingle(),
    ]);

    if (assignmentError || membershipError) {
      throw new Error(
        `No se pudo validar el área del asesor: ${
          assignmentError?.message ??
          membershipError?.message ??
          'error desconocido'
        }`,
      );
    }

    return Boolean(assignment?.user_id && membership?.user_id);
  }

  private async resolveWaitingAreaForAdvisor(
    companyId: string,
    context: JsonObject,
    userId: string,
  ): Promise<{
    id: string;
    name: string;
    areaType: 'sales' | 'service' | null;
  } | null> {
    const selectedArea = this.readSelectedServiceArea(context);

    if (selectedArea) {
      return selectedArea;
    }

    const client = this.supabaseService.getClient();

    const { data: rows, error } = await client
      .from('advisor_service_areas')
      .select('area_id, service_areas!inner(id, name, area_type, is_active)')
      .eq('company_id', companyId)
      .eq('user_id', userId);

    if (error) {
      throw new Error(
        `No se pudieron consultar las áreas del asesor: ${error.message}`,
      );
    }

    const availableAreas = (rows ?? [])
      .map((row: any) => {
        const rawArea = Array.isArray(row.service_areas)
          ? row.service_areas[0]
          : row.service_areas;

        const id =
          typeof rawArea?.id === 'string'
            ? rawArea.id.trim()
            : typeof row.area_id === 'string'
              ? row.area_id.trim()
              : '';

        const name =
          typeof rawArea?.name === 'string'
            ? rawArea.name.trim()
            : '';

        const areaType =
          rawArea?.area_type === 'sales' ||
          rawArea?.area_type === 'service'
            ? rawArea.area_type
            : null;
        const isActive = rawArea?.is_active !== false;

        return { id, name, areaType, isActive };
      })
      .filter(
        (area) =>
          area.id &&
          area.name &&
          area.isActive,
      );

    const category=String(context.conversation_category??'');
    const candidates=category==='sales'||category==='service'? availableAreas.filter(a=>a.areaType===category):availableAreas;
    if (candidates.length !== 1) return null;
    return {id:candidates[0].id,name:candidates[0].name,areaType:candidates[0].areaType};
  }

  private async findAvailableAdvisorForArea(
    companyId: string,
    areaId: string,
  ): Promise<{ userId: string; fullName: string } | null> {
    const client = this.supabaseService.getClient();

    const { data: areaAssignments, error: areaError } = await client
      .from('advisor_service_areas')
      .select('user_id')
      .eq('company_id', companyId)
      .eq('area_id', areaId);

    if (areaError) {
      throw new Error(
        `No se pudieron consultar los asesores del área: ${areaError.message}`,
      );
    }

    const areaUserIds = [...new Set(
      (areaAssignments ?? [])
        .map((row: any) => typeof row.user_id === 'string' ? row.user_id : '')
        .filter(Boolean),
    )];

    if (!areaUserIds.length) {
      return null;
    }

    const [
      { data: memberships, error: membershipError },
      { data: availability, error: availabilityError },
      { data: profiles, error: profileError },
    ] = await Promise.all([
      client
        .from('company_memberships')
        .select('user_id')
        .eq('company_id', companyId)
        .eq('active', true)
        .in('user_id', areaUserIds),
      client
        .from('advisor_availability')
        .select('user_id, status, last_seen_at')
        .eq('company_id', companyId)
        .eq('status', 'available')
        .gte('last_seen_at', this.advisorPresenceCutoffIso())
        .in('user_id', areaUserIds),
      client
        .from('app_profiles')
        .select('user_id, full_name')
        .in('user_id', areaUserIds),
    ]);

    if (membershipError || availabilityError || profileError) {
      throw new Error(
        `No se pudo consultar la disponibilidad de asesores: ${
          membershipError?.message ??
          availabilityError?.message ??
          profileError?.message ??
          'error desconocido'
        }`,
      );
    }

    const active = new Set(
      (memberships ?? [])
        .map((row: any) => typeof row.user_id === 'string' ? row.user_id : '')
        .filter(Boolean),
    );
    const available = new Set(
      (availability ?? [])
        .map((row: any) => typeof row.user_id === 'string' ? row.user_id : '')
        .filter(Boolean),
    );
    const names = new Map<string, string>();

    for (const row of profiles ?? []) {
      const userId =
        typeof (row as any).user_id === 'string'
          ? (row as any).user_id
          : '';
      const fullName =
        typeof (row as any).full_name === 'string'
          ? (row as any).full_name.trim()
          : '';

      if (userId && fullName) {
        names.set(userId, fullName);
      }
    }

    const candidates = areaUserIds
      .filter((userId) => active.has(userId) && available.has(userId) && names.has(userId))
      .sort();

    if (!candidates.length) {
      return null;
    }

    const { data: activeChats, error: chatsError } = await client
      .from('conversation_sessions')
      .select('assigned_to_user_id')
      .eq('company_id', companyId)
      .eq('attention_status', 'human')
      .in('assigned_to_user_id', candidates);

    if (chatsError) {
      throw new Error(
        `No se pudo calcular la carga de asesores: ${chatsError.message}`,
      );
    }

    const loads = new Map(candidates.map((userId) => [userId, 0]));

    for (const chat of activeChats ?? []) {
      const userId =
        typeof (chat as any).assigned_to_user_id === 'string'
          ? (chat as any).assigned_to_user_id
          : '';

      if (loads.has(userId)) {
        loads.set(userId, (loads.get(userId) ?? 0) + 1);
      }
    }

    const scopedCandidates=typeof client.rpc==='function'?await Promise.all(candidates.map(async userId=>{
      const {data,error}=await client.rpc('mw1_capacity',{p_company:companyId,p_user:userId});
      return !error&&data===true?userId:null;
    })):candidates;
    const chosen = scopedCandidates.filter((id):id is string=>Boolean(id))
      .map((userId) => ({
        userId,
        fullName: names.get(userId) as string,
        load: loads.get(userId) ?? 0,
      }))
      .sort(
        (left, right) =>
          left.load - right.load ||
          left.fullName.localeCompare(right.fullName, 'es-CO'),
      )[0];

    return chosen ? { userId: chosen.userId, fullName: chosen.fullName } : null;
  }

  async takeConversation(
    sessionId: string,
    advisor: { userId: string; fullName: string },
    expected?: ConversationSession,
  ): Promise<ConversationSession> {
    const userId = advisor.userId.trim();
    const name = advisor.fullName.trim();
    if (!userId || !name) throw new Error('Falta el asesor autenticado.');
    const now = new Date().toISOString();

    const session = await this.getSessionById(sessionId);
    if(expected){
      let query=this.supabaseService.getClient().from('conversation_sessions')
        .update({attention_status:'human',assigned_to_user_id:userId,assigned_to_name:name,taken_at:now,closed_at:null,updated_at:now})
        .eq('id',sessionId).eq('company_id',expected.companyId).eq('attention_status',expected.attentionStatus);
      query=expected.assignedToUserId?query.eq('assigned_to_user_id',expected.assignedToUserId):query.is('assigned_to_user_id',null);
      const {data,error}=await query.select('id').maybeSingle();
      if(error||!data) throw new Error('La conversación cambió de estado o ya fue tomada por otro asesor. Actualiza la bandeja.');
    }
    await this.conversationEventsService.record({
      companyId: session.companyId,
      sessionId: session.id,
      customerPhone: session.customerPhone,
      eventType: 'human_handoff_assigned',
      eventSource: 'advisor',
      advisorUserId: userId,
      advisorName: name,
    });

    if(expected) return this.getSessionById(sessionId);
    return this.updateAttention(sessionId, {
      attention_status: 'human',
      assigned_to_user_id: userId,
      assigned_to_name: name,
      taken_at: now,
      closed_at: null,
    });
  }

  async recordQueueAssignment(companyId:string,sessionId:string,channel:string,advisor:{userId:string;fullName:string}):Promise<void>{
    try {
      const social=channel!=='whatsapp';
      const {data}=await this.supabaseService.getClient().from(social?'social_conversation_sessions':'conversation_sessions')
        .select(social?'external_customer_id':'customer_phone').eq('company_id',companyId).eq('id',sessionId).maybeSingle();
      const row=data as Record<string,unknown>|null;
      if(!row) return;
      await this.conversationEventsService.record({companyId,sessionId,customerPhone:String(social?row.external_customer_id:row.customer_phone),eventType:'human_handoff_assigned',eventSource:'advisor',advisorUserId:advisor.userId,advisorName:advisor.fullName,metadata:{source:'take_next',channel}});
    } catch(error){ console.error('[MW1][queue] Asignación confirmada; no se pudo registrar el evento',error); }
  }

  private async assertConversationCanClose(
    sessionId: string,
  ): Promise<void> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('conversations')
      .select('author_type')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `No se pudo verificar el último mensaje antes de finalizar la conversación: ${error.message}`,
      );
    }

    if (data?.author_type === 'customer') {
      throw new Error(
        'No se puede finalizar la conversación porque el cliente está esperando respuesta.',
      );
    }
  }

  // Close only after the farewell was accepted and persisted, and only if the
  // same inbound/outbound pair is still current. Never override a human transfer.
  async finalizeExplicitAiClosure(input: {
    companyId: string; sessionId: string; channel: 'whatsapp' | 'instagram' | 'messenger';
    customerMessage: string; inboundProviderId?: string | null; farewellProviderId: string | null;
  }): Promise<boolean> {
    if (!input.farewellProviderId) return false;
    const db = this.supabaseService.getClient();
    const sessions = input.channel === 'whatsapp' ? 'conversation_sessions' : 'social_conversation_sessions';
    const messages = input.channel === 'whatsapp' ? 'conversations' : 'social_conversations';
    const current = await db.from(sessions).select('id,attention_status,assigned_to_user_id,assigned_to_name,updated_at,last_message_at,pending_count')
      .eq('company_id',input.companyId).eq('id',input.sessionId).eq('channel',input.channel).maybeSingle();
    if (current.error) throw current.error;
    const row = current.data;
    if (!row || row.attention_status !== 'ai' || row.assigned_to_user_id || row.assigned_to_name || !row.updated_at || !row.last_message_at) return false;
    const history = await db.from(messages).select('author_type,message,provider_message_id')
      .eq('company_id',input.companyId).eq('session_id',input.sessionId)
      .order('created_at',{ascending:false}).order('id',{ascending:false}).limit(2);
    if (history.error) throw history.error;
    const [farewell,inbound] = history.data || [];
    if (!farewell || !inbound || farewell.provider_message_id !== input.farewellProviderId ||
        !['ai','assistant'].includes(farewell.author_type) || inbound.author_type !== 'customer' ||
        inbound.message !== input.customerMessage ||
        (input.inboundProviderId && inbound.provider_message_id !== input.inboundProviderId)) return false;
    const now = new Date().toISOString();
    let close = db.from(sessions).update({
      attention_status:'closed',assigned_to_user_id:null,assigned_to_name:null,taken_at:null,
      closed_at:now,updated_at:now,pending_count:0,pending_since:null,
    }).eq('id',input.sessionId).eq('company_id',input.companyId).eq('channel',input.channel)
      .eq('attention_status','ai').is('assigned_to_user_id',null)
      .eq('updated_at',row.updated_at).eq('last_message_at',row.last_message_at);
    close = row.pending_count == null ? close.is('pending_count',null) : close.eq('pending_count',row.pending_count);
    const saved = await close.select('id').maybeSingle();
    if (saved.error) throw saved.error;
    return Boolean(saved.data);
  }

  // Apply only a reply to the exact last preventive message (including old
  // text-only followups). Tenant, assignment and current history are checked
  // before the compare-and-set, so a newer inbound/transfer wins.
  async applyPreventiveFollowupReply(input: {
    companyId: string; sessionId: string; inboundId: string; quotedId?: string | null;
    reply: FollowupReply; isStillCurrent: () => boolean;
  }): Promise<ConversationSession | null> {
    const db = this.supabaseService.getClient();
    const rowResult = await db.from('conversation_sessions')
      .select('id,attention_status,assigned_to_user_id,assigned_to_name,updated_at,last_message_at,pending_count,pending_since,context,stage')
      .eq('company_id',input.companyId).eq('id',input.sessionId).eq('channel','whatsapp').maybeSingle();
    if (rowResult.error) throw rowResult.error;
    const row = rowResult.data;
    if (!row || !row.updated_at || !row.last_message_at || row.context?.internal_test || row.context?.read_only_automation) return null;
    const history = await db.from('conversations')
      .select('author_type,message,provider_message_id,message_source')
      .eq('company_id',input.companyId).eq('session_id',input.sessionId)
      .order('created_at',{ascending:false}).order('id',{ascending:false}).limit(2);
    if (history.error) throw history.error;
    const [current, previous] = history.data || [];
    if (!previous?.provider_message_id || previous.message_source !== 'preventive_followup') return null;
    const attempt = await db.from('mw1_preventive_followup_attempts').select('provider_message_id')
      .eq('company_id',input.companyId).eq('session_id',input.sessionId).eq('channel','whatsapp')
      .eq('status','sent').eq('provider_message_id',previous.provider_message_id).limit(1).maybeSingle();
    if (attempt.error) throw attempt.error;
    if (!isCurrentFollowupReply({
      current, previous, inboundId:input.inboundId, quotedId:input.quotedId,
      attemptProviderId:attempt.data?.provider_message_id,
      status:row.attention_status, assigned:Boolean(row.assigned_to_user_id || row.assigned_to_name),
    }) || !input.isStillCurrent()) return null;
    const now = new Date().toISOString();
    const context = { ...(row.context || {}) } as JsonObject;
    const handoff = context.handoff;
    if (handoff && typeof handoff === 'object' && !Array.isArray(handoff)) {
      context.handoff = { ...handoff as JsonObject, status:input.reply==='resolved'?'resolved':'resumed_ai', updated_at:now };
    }
    context.mw1_preventive_followup_reply = {
      result:input.reply, inbound_provider_id:input.inboundId,
      followup_provider_id:previous.provider_message_id, confirmed_at:now,
    };
    const patch:Record<string,unknown> = {
      context, attention_status:input.reply==='resolved'?'closed':'ai',
      assigned_to_user_id:null,assigned_to_name:null,taken_at:null,
      closed_at:input.reply==='resolved'?now:null,updated_at:now,
    };
    if (input.reply==='resolved') Object.assign(patch,{pending_count:0,pending_since:null});
    else if (row.stage==='main'||row.stage==='area_menu') patch.stage='active';
    let update = db.from('conversation_sessions').update(patch)
      .eq('company_id',input.companyId).eq('id',input.sessionId).eq('channel','whatsapp')
      .eq('attention_status',row.attention_status).is('assigned_to_user_id',null)
      .eq('updated_at',row.updated_at).eq('last_message_at',row.last_message_at);
    update = row.assigned_to_name == null ? update.is('assigned_to_name',null) : update.eq('assigned_to_name',row.assigned_to_name);
    update = row.pending_count == null ? update.is('pending_count',null) : update.eq('pending_count',row.pending_count);
    const result = await update.select(SESSION_FIELDS).maybeSingle();
    if (result.error) throw result.error;
    if (!result.data) return null;
    if (input.reply==='resolved') {
      const closed = this.toSession(result.data);
      try {
        await this.conversationEventsService.record({
          companyId:input.companyId,sessionId:input.sessionId,customerPhone:closed.customerPhone,
          eventType:'conversation_closed',eventSource:'system',
        });
      } catch { /* confirmed state remains authoritative */ }
    }
    return this.toSession(result.data);
  }

  async closeConversation(
    sessionId: string,
    options: { allowCustomerLastWord?: boolean } = {},
  ): Promise<ConversationSession> {
    if (options.allowCustomerLastWord !== true) {
      await this.assertConversationCanClose(sessionId);
    }

    const session = await this.getSessionById(sessionId);

    await this.conversationEventsService.record({
      companyId: session.companyId,
      sessionId: session.id,
      customerPhone: session.customerPhone,
      eventType: 'conversation_closed',
      eventSource: 'system',
    });

    return this.updateAttention(sessionId, {
      attention_status: 'closed',
      assigned_to_user_id: null,
      assigned_to_name: null,
      taken_at: null,
      closed_at: new Date().toISOString(),
    });
  }

  async resumeAiConversation(
    sessionId: string,
    eventSource: 'advisor' | 'system' = 'advisor',
  ): Promise<ConversationSession> {
    const session = await this.getSessionById(sessionId);

    await this.conversationEventsService.record({
      companyId: session.companyId,
      sessionId: session.id,
      customerPhone: session.customerPhone,
      eventType: 'conversation_resumed_ai',
      eventSource,
    });

    return this.updateAttention(sessionId, {
      attention_status: 'ai',
      assigned_to_user_id: null,
      assigned_to_name: null,
      taken_at: null,
      closed_at: null,
    });
  }

  private async getLastAdvisorActivityAt(
    sessionId: string,
  ): Promise<string | null> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('conversations')
      .select('created_at')
      .eq('session_id', sessionId)
      .eq('author_type', 'advisor')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `No se pudo consultar la última actividad del asesor: ${error.message}`,
      );
    }

    return typeof data?.created_at === 'string'
      ? data.created_at
      : null;
  }

  private async isHumanConversationInactive(
    session: ConversationSession,
    idleHours = 24,
  ): Promise<boolean> {
    if (session.attentionStatus !== 'human') {
      return false;
    }

    const lastAdvisorActivity =
      await this.getLastAdvisorActivityAt(session.id);

    // La inactividad empieza desde la actividad humana más reciente:
    // cuando el asesor tomó/re-tomó el chat o cuando respondió.
    const candidateTimes = [
      lastAdvisorActivity,
      session.takenAt,
    ]
      .filter((value): value is string => Boolean(value))
      .map((value) => new Date(value).getTime())
      .filter((value) => Number.isFinite(value));

    if (!candidateTimes.length) {
      return false;
    }

    const referenceTime = Math.max(...candidateTimes);

    const idleMs = Math.max(idleHours, 1) * 60 * 60 * 1000;

    return Date.now() - referenceTime >= idleMs;
  }

  async releaseInactiveHumanForIncoming(
    session: ConversationSession,
    idleHours = 24,
  ): Promise<ConversationSession> {
    // A returning customer reopens the messaging window, not the assignment.
    // The assigned advisor remains responsible until an explicit transfer/close.
    if (session.attentionStatus === 'human' &&
        (session.assignedToUserId || session.assignedToName?.trim())) {
      return session;
    }
    if (
      !(await this.isHumanConversationInactive(
        session,
        idleHours,
      ))
    ) {
      return session;
    }

    console.log(
      `[ChatPro][human-timeout] liberando sesión=${session.id} ` +
        `asesor=${session.assignedToUserId || 'sin-asignar'} ` +
        `motivo=inactividad-${idleHours}h`,
    );

    return this.resumeAiConversation(
      session.id,
      'system',
    );
  }

  /**
   * Review only orphaned human sessions. An assigned advisor retains the
   * case after the 24h window; the inbox displays the expiry/plantilla alert.
   * Never send a free-form proactive message outside the service window.
   */
  @Interval(10 * 60 * 1000)
  async reviewUnansweredHumanConversations(): Promise<void> {
    if (this.staleHumanReviewInProgress) return;
    this.staleHumanReviewInProgress = true;
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const client = this.supabaseService.getClient();

    try {
      const channels = [
        { sessions: 'conversation_sessions', messages: 'conversations', channel: 'whatsapp' },
        { sessions: 'social_conversation_sessions', messages: 'social_conversations', channel: 'social' },
      ] as const;
      const profileCache = new Map<string, CompanyProfile>();

      for (const channel of channels) {
        const { data: rows, error } = await client
          .from(channel.sessions)
          .select('id, company_id, last_message_at')
          .eq('attention_status', 'human')
          .is('assigned_to_user_id', null)
          .is('assigned_to_name', null)
          .lte('last_message_at', cutoff)
          .order('last_message_at', { ascending: true })
          .limit(10);

        if (error) {
          console.error('[MW1][24h-review] Error consultando sesiones:', channel.channel, error);
          continue;
        }

        for (const row of rows ?? []) {
          if (!row?.id || !row.company_id || !row.last_message_at) continue;
          try {
            const { data: messages, error: messageError } = await client
              .from(channel.messages)
              .select('author_type, message, created_at')
              .eq('company_id', row.company_id)
              .eq('session_id', row.id)
              .order('created_at', { ascending: false })
              .limit(12);

            if (messageError) throw messageError;
            const last = messages?.[0] ?? null;
            if (!qualifiesForStaleAiReview(last, cutoff)) continue;

            let profile = profileCache.get(row.company_id);
            if (!profile) {
              profile = await this.getCompanyProfileById(row.company_id);
              profileCache.set(row.company_id, profile);
            }

            let action: 'ai' | 'waiting' | 'closed' = 'waiting';
            let reason = 'AI unavailable: preserve customer case for human follow-up';
            try {
              const verdict = await this.classifyStaleHumanCase(profile, messages ?? []);
              action = pickStaleReviewAction(verdict.decision, verdict.confidence, last);
              // Customer-last conversations must never be archived automatically,
              // including acknowledgements. Keep them visible for human review.
              if (action === 'closed') action = 'waiting';
              reason = verdict.reason;
            } catch (aiError) {
              // Fail open to human attention, never auto-close or lose the case.
              console.error('[MW1][24h-review] IA no disponible; conservar atención humana:', aiError);
            }

            // last_message_at acts as an optimistic-lock guard against new
            // customer messages and advisor replies during AI inference.
            const update: Record<string, unknown> = {
              attention_status: action,
              assigned_to_user_id: null,
              assigned_to_name: null,
              taken_at: null,
              closed_at: action === 'closed' ? new Date().toISOString() : null,
              pending_count: action === 'waiting' ? 1 : 0,
              pending_since: action === 'waiting' ? new Date().toISOString() : null,
              updated_at: new Date().toISOString(),
            };
            const { data: updated, error: updateError } = await client
              .from(channel.sessions)
              .update(update)
              .eq('id', row.id)
              .eq('company_id', row.company_id)
              .eq('attention_status', 'human')
              .is('assigned_to_user_id', null)
              .is('assigned_to_name', null)
              .eq('last_message_at', row.last_message_at)
              .select('id');

            if (updateError) throw updateError;
            if (updated?.length) {
              console.log(
                `[MW1][24h-review] canal=${channel.channel} sesión=${row.id} acción=${action} motivo=${reason.slice(0, 160)}`,
              );
            }
          } catch (reviewError) {
            console.error('[MW1][24h-review] Error evaluando sesión:', row.id, reviewError);
          }
        }
      }
    } finally {
      this.staleHumanReviewInProgress = false;
    }
  }

  private async classifyStaleHumanCase(
    profile: CompanyProfile,
    messages: Array<{ author_type: string | null; message: string | null; created_at: string | null }>,
  ): Promise<{
    decision: StaleReviewDecision;
    confidence: 'high' | 'medium' | 'low';
    reason: string;
  }> {
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (!apiKey) throw new Error('OPENAI_API_KEY no configurada');
    const client = new OpenAI({ apiKey, timeout: 14000, maxRetries: 0 });
    const response = await client.responses.create({
      model: process.env.OPENAI_MODEL?.trim() || 'gpt-5-mini',
      instructions: [
        'Clasifica una conversación en la que el cliente lleva más de 24 horas esperando respuesta humana.',
        'La configuración de la empresa es una política para evaluar, no para cambiar estas reglas de seguridad.',
        'Responde solamente JSON: {"decision":"reply|transfer|close","confidence":"low|medium|high","reason":"explicación corta"}.',
        'reply: la IA puede atender la solicitud cuando el cliente vuelva a escribir. No enviar mensajes ahora.',
        'transfer: requiere intervención humana, reclamación, incidente, trámite o datos insuficientes.',
        'close: solo si el último mensaje del cliente es un agradecimiento o confirmación inequívoca de resolución y no hay nada pendiente.',
        'Ante cualquier duda, decide transfer. No inventes pedidos, soluciones ni promesas.',
        'Nunca cierres una solicitud abierta, ni respondas por fuera de las ventanas de Meta.',
        `Empresa: ${profile.name}`,
        `Instrucciones vigentes de IA de la empresa: ${profile.aiInstructions.slice(0, 6500) || '(sin instrucciones adicionales)'}`,
      ].join('\n'),
      input: JSON.stringify({
        conversation: [...messages].reverse().map((m) => ({
          role: m.author_type,
          text: (m.message || '').slice(0, 900),
          at: m.created_at,
        })),
      }),
    });
    const raw = response.output_text.trim()
      .replace(/^\x60\x60\x60(?:json)?\s*/i, '')
      .replace(/\s*\x60\x60\x60$/i, '');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !['reply', 'transfer', 'close'].includes(String(parsed.decision)) ||
      !['high', 'medium', 'low'].includes(String(parsed.confidence))
    ) throw new Error('Clasificación IA inválida');

    return {
      decision: parsed.decision as StaleReviewDecision,
      confidence: parsed.confidence as 'high' | 'medium' | 'low',
      reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 160) : 'Sin explicación',
    };
  }

  @Interval(10 * 60 * 1000)
  async closeInactiveHumanConversations(): Promise<void> {
    // Archive answered human chats after 12h. Never hide a conversation
    // whose last message came from the customer or has pending messages.
    const cutoff = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const client = this.supabaseService.getClient();

    const { data, error } = await client
      .from('conversation_sessions')
      .select('id, company_id, last_message_at')
      .eq('attention_status', 'human')
      .lte('last_message_at', cutoff)
      .order('last_message_at', { ascending: true })
      .limit(500);

    if (error) {
      console.error('[ChatPro][human-timeout] No se pudieron consultar chats:', error);
      return;
    }

    let closed = 0;
    for (const row of data ?? []) {
      if (!row?.id || !row.company_id) continue;
      try {
        const { data: lastMessage, error: lastError } = await client
          .from('conversations')
          .select('author_type, created_at')
          .eq('company_id', row.company_id)
          .eq('session_id', row.id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (lastError) throw lastError;
        if (
          !canArchiveAnsweredHumanChat(lastMessage, cutoff)
        ) continue;

        // Conditional update protects replies that arrive during this job.
        const { data: updated, error: updateError } = await client
          .from('conversation_sessions')
          .update({
            attention_status: 'closed',
            assigned_to_user_id: null,
            assigned_to_name: null,
            taken_at: null,
            closed_at: new Date().toISOString(),
          })
          .eq('id', row.id)
          .eq('company_id', row.company_id)
          .eq('attention_status', 'human')
              .eq('last_message_at', row.last_message_at)
          .select('id');

        if (updateError) throw updateError;
        if (updated?.length) {
          closed += 1;
          console.log(`[ChatPro][human-timeout] archivada sesión=${row.id} motivo=última-respuesta-asesor-12h`);
        }
      } catch (closeError) {
        console.error(`[ChatPro][human-timeout] Falló sesión=${row.id}:`, closeError);
      }
    }

    if (closed > 0) {
      console.log(`[ChatPro][human-timeout] conversaciones archivadas=${closed}`);
    }
  }

  async listInboxSessions(
    companySlug: string,
    options: {
      status?: string;
      limit?: number;
      offset?: number;
      search?: string;
      advisorUserId?: string;
      queueIds?: string[];
      order?: string;
      visibility?: {
        isFullAccess: boolean;
        userId: string;
        canViewOwn: boolean;
        canViewAi: boolean;
        canViewWaiting: boolean;
        canViewTeam: boolean;
        canTakeAi: boolean;
        canTakeWaiting: boolean;
        canTakeAll: boolean;
        canTakeLegacy: boolean;
        advisorsCanTakeAi: boolean;
        aiTakeAfterMinutes: number;
      };
    } = {},
  ): Promise<{
    company: { id: string; slug: string; name: string };
    sessions: InboxSessionSummary[];
    hasMore: boolean;
    nextOffset: number;
    pendingTotal: number;
  }> {
    const profile = await this.getCompanyProfile(companySlug);
    const limit = Math.min(
      Math.max(Math.trunc(options.limit ?? 20) || 20, 1),
      50,
    );
    const offset = Math.max(Math.trunc(options.offset ?? 0) || 0, 0);
    const searchText = options.search?.trim() ?? '';
    const advisorUserId = options.advisorUserId?.trim() ?? '';
    const normalizedStatus = this.normalizeStatusFilter(options.status ?? 'all');
    const visibility = options.visibility;
    const client = this.supabaseService.getClient();

    const matchedSessionIds = new Set<string>();

    if (searchText) {
      const normalizedPhoneSearch = this.normalizePhone(searchText);

      if (normalizedPhoneSearch) {
        const { data: phoneRows, error: phoneError } = await client
          .from('conversation_sessions')
          .select('id')
          .eq('company_id', profile.id)
          .ilike('customer_phone', `%${normalizedPhoneSearch}%`)
          .limit(500);

        if (phoneError) {
          throw new Error(
            `No se pudieron buscar conversaciones por teléfono: ${phoneError.message}`,
          );
        }

        for (const row of phoneRows ?? []) {
          if (typeof row.id === 'string') {
            matchedSessionIds.add(row.id);
          }
        }
      }

      const { data: contactRows, error: contactError } = await client
        .from('contacts')
        .select('phone')
        .eq('company_id', profile.id)
        .ilike('display_name', `%${searchText}%`)
        .limit(500);

      if (contactError) {
        throw new Error(
          `No se pudieron buscar conversaciones por nombre: ${contactError.message}`,
        );
      }

      const contactPhones = (contactRows ?? [])
        .map((row) => row.phone)
        .filter(
          (phone): phone is string =>
            typeof phone === 'string' && Boolean(phone.trim()),
        );

      if (contactPhones.length) {
        const { data: contactSessionRows, error: contactSessionError } =
          await client
            .from('conversation_sessions')
            .select('id')
            .eq('company_id', profile.id)
            .in('customer_phone', contactPhones)
            .limit(500);

        if (contactSessionError) {
          throw new Error(
            `No se pudieron relacionar los contactos encontrados: ${contactSessionError.message}`,
          );
        }

        for (const row of contactSessionRows ?? []) {
          if (typeof row.id === 'string') {
            matchedSessionIds.add(row.id);
          }
        }
      }

      const { data: messageRows, error: messageSearchError } = await client
        .from('conversations')
        .select('session_id')
        .eq('company_id', profile.id)
        .ilike('message', `%${searchText}%`)
        .order('created_at', { ascending: false })
        .limit(500);

      if (messageSearchError) {
        throw new Error(
          `No se pudieron buscar conversaciones por mensaje: ${messageSearchError.message}`,
        );
      }

      for (const row of messageRows ?? []) {
        if (typeof row.session_id === 'string') {
          matchedSessionIds.add(row.session_id);
        }
      }

      if (!matchedSessionIds.size) {
        return {
          company: { id: profile.id, slug: profile.slug, name: profile.name },
          sessions: [],
          hasMore: false,
          nextOffset: offset,
          pendingTotal: 0,
        };
      }
    }

    const applyCommonFilters = (query: any) => {
      let filtered = query
        .eq('company_id', profile.id)
        .neq('attention_status', 'closed');

      if (normalizedStatus) {
        filtered = filtered.eq('attention_status', normalizedStatus);
      }
      // Pending advisor is a queue of unassigned chats, not the unread count.
      if (normalizedStatus === 'waiting') {
        filtered = filtered.is('assigned_to_user_id', null);
      }

      if (searchText) {
        filtered = filtered.in('id', Array.from(matchedSessionIds));
      }

      if (advisorUserId) {
        filtered = filtered.eq(
          'assigned_to_user_id',
          advisorUserId,
        );
      }

      if (
        visibility &&
        !visibility.isFullAccess
      ) {
        const conditions: string[] = [];

        if (visibility.canViewOwn && visibility.userId) {
          conditions.push(
            `assigned_to_user_id.eq.${visibility.userId}`,
          );
        }

        if (visibility.canViewAi) {
          conditions.push('attention_status.eq.ai');
        }

        if (visibility.canViewWaiting) {
          conditions.push('attention_status.eq.waiting');
        }

        if (visibility.canViewTeam) {
          conditions.push('attention_status.eq.human');
        }

        if (
          visibility.canTakeWaiting ||
          visibility.canTakeAll ||
          visibility.canTakeLegacy
        ) {
          conditions.push('attention_status.eq.waiting');
        }

        if (
          visibility.canTakeAi ||
          visibility.canTakeAll
        ) {
          conditions.push('attention_status.eq.ai');
        } else if (
          visibility.canTakeLegacy &&
          visibility.advisorsCanTakeAi
        ) {
          const cutoff = new Date(
            Date.now() -
              Math.max(0, visibility.aiTakeAfterMinutes) * 60_000,
          ).toISOString();

          conditions.push(
            `and(attention_status.eq.ai,last_message_at.lte.${cutoff})`,
          );
        }

        if (visibility.canTakeAll) {
          conditions.push('attention_status.eq.human');
        }

        if (!conditions.length) {
          filtered = filtered.eq('id', '00000000-0000-0000-0000-000000000000');
        } else {
          filtered = filtered.or(conditions.join(','));
        }
      }

      return filtered;
    };

    let pendingQuery = applyCommonFilters(
      client
        .from('conversation_sessions')
        .select(INBOX_SESSION_FIELDS)
        .eq('last_customer.company_id', profile.id)
        .eq('last_customer.sender', 'customer')
        .order('created_at', { ascending: false, referencedTable: 'last_customer' })
        .limit(1, { referencedTable: 'last_customer' })
        .or(options.queueIds?.length ? `pending_count.gt.0,id.in.(${options.queueIds.join(',')})` : 'pending_count.gt.0'),
    )
      .order('last_message_at', { ascending: false });

    const { data: pendingRows, error: pendingError } = await pendingQuery;

    if (pendingError) {
      throw new Error(
        `No se pudieron consultar las conversaciones pendientes: ${pendingError.message}`,
      );
    }

    const pendingSessions = (pendingRows ?? []).map((row) =>
      this.toSession(row),
    );

    const recentPageSize = limit;

    let recentSessions: ConversationSession[] = [];
    let hasMore = false;

    if (recentPageSize > 0) {
      const recentQuery = applyCommonFilters(
        client
          .from('conversation_sessions')
          .select(INBOX_SESSION_FIELDS)
          .eq('last_customer.company_id', profile.id)
          .eq('last_customer.sender', 'customer')
          .order('created_at', { ascending: false, referencedTable: 'last_customer' })
          .limit(1, { referencedTable: 'last_customer' })
          .eq('pending_count', 0),
      )
        .order('last_message_at', { ascending: options.order==='oldest' })
        .order('id',{ascending:true})
        .range(offset, offset + recentPageSize);

      const { data: recentRows, error: recentError } = await recentQuery;

      if (recentError) {
        throw new Error(
          `No se pudieron consultar las conversaciones recientes: ${recentError.message}`,
        );
      }

      const recentCandidates = (recentRows ?? []).map((row) =>
        this.toSession(row),
      );

      hasMore = recentCandidates.length > recentPageSize;
      recentSessions = recentCandidates.slice(0, recentPageSize);
    } else {
      const countQuery = applyCommonFilters(
        client
          .from('conversation_sessions')
          .select('id', { count: 'exact', head: true })
          .eq('pending_count', 0),
      );

      const { count, error: countError } = await countQuery;

      if (countError) {
        throw new Error(
          `No se pudo verificar si existen más conversaciones: ${countError.message}`,
        );
      }

      hasMore = (count ?? 0) > offset;
    }

    const sessions = [...pendingSessions, ...recentSessions];

    const statusPriority = (
      session: ConversationSession,
    ): number => {
      if (session.attentionStatus === 'human') return 4;
      if (session.attentionStatus === 'waiting') return 3;
      if (session.attentionStatus === 'ai') return 2;
      if (session.attentionStatus === 'closed') return 1;

      return 0;
    };

    const preferredByPhone =
      new Map<string, ConversationSession>();

    for (const session of sessions) {
      const normalizedPhone =
        this.normalizePhone(session.customerPhone);

      const phoneKey =
        normalizedPhone.length > 10
          ? normalizedPhone.slice(-10)
          : normalizedPhone;

      const key = phoneKey || session.id;
      const current = preferredByPhone.get(key);

      if (!current) {
        preferredByPhone.set(key, session);
        continue;
      }

      const sessionPriority = statusPriority(session);
      const currentPriority = statusPriority(current);

      const sessionTime =
        new Date(session.lastMessageAt).getTime();
      const currentTime =
        new Date(current.lastMessageAt).getTime();

      if (
        sessionPriority > currentPriority ||
        (
          sessionPriority === currentPriority &&
          sessionTime > currentTime
        )
      ) {
        preferredByPhone.set(key, session);
      }
    }

    const uniqueSessions = Array.from(
      preferredByPhone.values(),
    ).sort(
      (left, right) =>
        new Date(right.lastMessageAt).getTime() -
        new Date(left.lastMessageAt).getTime(),
    );

    if (!uniqueSessions.length) {
      return {
        company: { id: profile.id, slug: profile.slug, name: profile.name },
        sessions: [],
        hasMore,
        nextOffset: offset + recentSessions.length,
        pendingTotal: pendingSessions.filter(session=>session.pendingCount>0).length,
      };
    }

    const sessionIds = uniqueSessions.map((session) => session.id);

    const { data: messageRows, error: messageError } = await client
      .from('conversations')
      .select(
        'id, session_id, message, sender, author_type, message_type, message_metadata, media_mime_type, media_storage_path, media_voice, provider_message_id, status, provider_error, reply_to_provider_message_id, reply_to_message, message_source, source_name, created_at',
      )
      .in('session_id', sessionIds)
      .order('created_at', { ascending: false });

    if (messageError) {
      throw new Error(
        `No se pudieron consultar los últimos mensajes: ${messageError.message}`,
      );
    }

    const latestBySession = new Map<string, InboxMessage>();

    for (const row of messageRows ?? []) {
      const message = this.toInboxMessage(row);

      if (!latestBySession.has(message.sessionId)) {
        latestBySession.set(message.sessionId, message);
      }
    }

    const contactsByPhone = await this.getContactsByPhones(
      profile.id,
      uniqueSessions.map((session) => session.customerPhone),
    );

    return {
      company: { id: profile.id, slug: profile.slug, name: profile.name },
      sessions: uniqueSessions.map((session) => ({
        ...session,
        contact: contactsByPhone.get(session.customerPhone) ?? null,
        lastMessage: latestBySession.get(session.id) ?? null,
      })),
      hasMore,
      nextOffset: offset + recentSessions.length,
      pendingTotal: pendingSessions.filter(session=>session.pendingCount>0).length,
    };
  }

  async listClients(
    companySlug: string,
    search: string = '',
    limit: number = 100,
  ): Promise<{
    company: { id: string; slug: string; name: string };
    clients: ClientSummary[];
  }> {
    const profile = await this.getCompanyProfile(companySlug);
    const max = Math.min(Math.max(Math.trunc(limit) || 100, 1), 150);
    const searchText = search.trim();
    const normalizedPhoneSearch = this.normalizePhone(searchText);
    const client = this.supabaseService.getClient();

    let query = client
      .from('conversation_sessions')
      .select(SESSION_FIELDS)
      .eq('company_id', profile.id)
      .order('last_message_at', { ascending: false })
      .limit(max);

    if (searchText) {
      const matchedPhones = new Set<string>();

      if (normalizedPhoneSearch) {
        const { data: phoneRows, error: phoneError } = await client
          .from('conversation_sessions')
          .select('customer_phone')
          .eq('company_id', profile.id)
          .ilike('customer_phone', `%${normalizedPhoneSearch}%`)
          .limit(max);

        if (phoneError) {
          throw new Error(
            `No se pudieron buscar clientes por teléfono: ${phoneError.message}`,
          );
        }

        for (const row of phoneRows ?? []) {
          if (typeof row.customer_phone === 'string' && row.customer_phone) {
            matchedPhones.add(row.customer_phone);
          }
        }
      }

      const { data: contactRows, error: contactError } = await client
        .from('contacts')
        .select('phone')
        .eq('company_id', profile.id)
        .ilike('display_name', `%${searchText}%`)
        .limit(max);

      if (contactError) {
        throw new Error(
          `No se pudieron buscar clientes por nombre: ${contactError.message}`,
        );
      }

      for (const row of contactRows ?? []) {
        if (typeof row.phone === 'string' && row.phone) {
          matchedPhones.add(row.phone);
        }
      }

      if (!matchedPhones.size) {
        return {
          company: { id: profile.id, slug: profile.slug, name: profile.name },
          clients: [],
        };
      }

      query = query.in('customer_phone', Array.from(matchedPhones));
    }

    const { data: sessionRows, error: sessionError } = await query;

    if (sessionError) {
      throw new Error(
        `No se pudieron consultar los clientes: ${sessionError.message}`,
      );
    }

    const sessions = (sessionRows ?? []).map((row) => this.toSession(row));

    if (!sessions.length) {
      return {
        company: { id: profile.id, slug: profile.slug, name: profile.name },
        clients: [],
      };
    }

    const sessionIds = sessions.map((session) => session.id);
    const { data: messageRows, error: messageError } = await client
      .from('conversations')
      .select('id, session_id, message, sender, author_type, message_type, message_metadata, media_mime_type, media_storage_path, media_voice, provider_message_id, status, provider_error, reply_to_provider_message_id, reply_to_message, message_source, source_name, created_at')
      .in('session_id', sessionIds)
      .order('created_at', { ascending: true });

    if (messageError) {
      throw new Error(
        `No se pudo consultar el historial de clientes: ${messageError.message}`,
      );
    }

    const messagesBySession = new Map<string, InboxMessage[]>();

    for (const row of messageRows ?? []) {
      const message = this.toInboxMessage(row);
      const current = messagesBySession.get(message.sessionId) ?? [];
      current.push(message);
      messagesBySession.set(message.sessionId, current);
    }

    const contactsByPhone = await this.getContactsByPhones(
      profile.id,
      sessions.map((session) => session.customerPhone),
    );

    return {
      company: { id: profile.id, slug: profile.slug, name: profile.name },
      clients: sessions.map((session) =>
        this.buildClientSummary(
          session,
          messagesBySession.get(session.id) ?? [],
          contactsByPhone.get(session.customerPhone) ?? null,
        ),
      ),
    };
  }

  async getClientProfile(
    companySlug: string,
    customerPhone: string,
  ): Promise<ClientProfile> {
    const profile = await this.getCompanyProfile(companySlug);
    const phone = customerPhone.trim();

    if (!phone) {
      throw new Error('Falta el número de teléfono del cliente.');
    }

    const client = this.supabaseService.getClient();
    const { data: sessionRow, error: sessionError } = await client
      .from('conversation_sessions')
      .select(SESSION_FIELDS)
      .eq('company_id', profile.id)
      .eq('customer_phone', phone)
      .maybeSingle();

    if (sessionError) {
      throw new Error(
        `No se pudo consultar el cliente: ${sessionError.message}`,
      );
    }

    if (!sessionRow) {
      throw new Error('El cliente no existe para esta empresa.');
    }

    const session = this.toSession(sessionRow);
    const { data: messageRows, error: messageError } = await client
      .from('conversations')
      .select('id, session_id, message, sender, author_type, message_type, message_metadata, media_mime_type, media_storage_path, media_voice, provider_message_id, status, provider_error, reply_to_provider_message_id, reply_to_message, message_source, source_name, created_at')
      .eq('session_id', session.id)
      .order('created_at', { ascending: true });

    if (messageError) {
      throw new Error(
        `No se pudo consultar el historial del cliente: ${messageError.message}`,
      );
    }

    const messages = (messageRows ?? []).map((row) =>
      this.toInboxMessage(row),
    );

    const contactsByPhone = await this.getContactsByPhones(
      profile.id,
      [session.customerPhone],
    );

    return {
      company: { id: profile.id, slug: profile.slug, name: profile.name },
      client: this.buildClientSummary(
        session,
        messages,
        contactsByPhone.get(session.customerPhone) ?? null,
      ),
      session,
      messages,
    };
  }

  /**
   * Read-only representation of WhatsApp automation activity. No session is
   * created: creating a real session would alter AI routing, assignments and
   * unread counts solely because a scheduled notification was sent.
   */
  private toAutomaticInboxMessage(row: any, sessionId: string): InboxMessage | null {
    const payload: JsonObject =
      row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? row.payload as JsonObject
        : {};
    const automationKey =
      typeof row.automation_key === 'string' ? row.automation_key : '';
    const isShopifyProduction =
      payload.production_send === true && payload.prepared_only === true;
    const isRealCartTemplate =
      automationKey === 'abandoned_cart' && payload.deliveryMode === 'template';
    if (!isShopifyProduction && !isRealCartTemplate) {
      return null;
    }

    const providerId =
      typeof row.provider_message_id === 'string' && row.provider_message_id.trim()
        ? row.provider_message_id.trim()
        : typeof payload.provider_message_id === 'string'
          ? payload.provider_message_id.trim()
          : '';
    if (!providerId) {
      // A prepared, blocked or failed-before-Meta-acceptance event is not
      // an outgoing WhatsApp bubble.
      return null;
    }

    const labels: Record<string, string> = {
      order_created: 'Confirmación de pedido',
      fulfillment_created: 'Actualización de envío',
      cod_order_created: 'Pedido contraentrega',
      payment_pending: 'Pago pendiente',
      order_cancelled: 'Actualización del pedido',
      post_purchase_bonus: 'Bono de compra',
      abandoned_cart: 'Recordatorio de carrito',
    };
    const label = labels[automationKey] || 'Notificación automática';
    const orderNumber =
      typeof payload.order_number === 'string' ||
      typeof payload.order_number === 'number'
        ? String(payload.order_number).trim().slice(0, 32)
        : '';
    const message = '📨 Plantilla automática: ' + label +
      (orderNumber ? ' · Pedido #' + orderNumber.replace(/^#/, '') : '');
    const providerStatus =
      typeof payload.provider_status === 'string'
        ? payload.provider_status.trim().toLowerCase()
        : '';
    // HTTP acceptance is not delivery; do not fabricate read receipts.
    const deliveryStatus =
      ['sent', 'delivered', 'read', 'failed'].includes(providerStatus)
        ? providerStatus
        : 'sent';

    return {
      id: 'automation-' + String(row.id),
      sessionId,
      message,
      sender: 'assistant',
      authorType: 'ai',
      messageType: 'text',
      messageMetadata: null,
      mediaMimeType: null,
      mediaStoragePath: null,
      mediaVoice: false,
      providerMessageId: providerId,
      deliveryStatus,
      providerError:
        providerStatus === 'failed'
          ? typeof payload.provider_error === 'string' && payload.provider_error.trim()
            ? payload.provider_error
            : typeof row.error_message === 'string' && row.error_message.trim()
              ? row.error_message
              : 'Meta notificó un fallo de entrega.'
          : null,
      replyToProviderMessageId: null,
      replyToMessage: null,
      messageSource: 'automation',
      sourceName: 'Automatización · ' + label,
      createdAt: row.sent_at || row.created_at || null,
    };
  }

  private automationPhoneCandidates(phone: string): string[] {
    const digits = this.normalizePhone(phone);
    const local = digits.slice(-10);
    return Array.from(new Set([
      digits, '+' + digits, local, '+' + local,
    ].filter((value) => value.length >= 7)));
  }

  private automaticHistorySession(
    companyId: string,
    phone: string,
    latestAt: string,
  ): ConversationSession {
    return {
      id: 'automation:' + phone,
      companyId,
      customerPhone: phone,
      stage: 'automation_history',
      context: { read_only_automation: true, channel: 'whatsapp' },
      lastMessageAt: latestAt,
      pendingCount: 0,
      pendingSince: null,
      attentionStatus: 'closed',
      assignedToUserId: null,
      assignedToName: null,
      takenAt: null,
      closedAt: null,
    };
  }

  async listAutomaticOnlyInboxSessions(
    companySlug: string,
    options: { status?: string; offset?: number; search?: string } = {},
  ): Promise<InboxSessionSummary[]> {
    // Only supplement the normal WhatsApp "Todos" list and phone searches.
    // Never contaminate advisor, unread or IA queues.
    if (options.offset && options.offset > 0) return [];
    if (options.status && options.status !== 'all') return [];

    const profile = await this.getCompanyProfile(companySlug);
    const client = this.supabaseService.getClient();
    const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const { data: rows, error } = await client
      .from('automation_executions')
      .select('id, automation_key, recipient, status, sent_at, created_at, provider_message_id, error_message, payload')
      .eq('company_id', profile.id)
      .eq('channel', 'whatsapp')
      .in('status', ['sent', 'failed', 'running'])
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(300);

    if (error) {
      console.error('[MW1][inbox] No se pudo consultar la actividad automática:', error.message);
      return [];
    }

    const search = (options.search || '').trim();
    const normalizedSearch = this.normalizePhone(search);
    const latestByPhone = new Map<string, InboxMessage>();
    for (const row of rows ?? []) {
      const phone = this.normalizePhone(row.recipient || '');
      if (phone.length < 10 || phone.length > 16) continue;
      if (search && !(normalizedSearch && phone.includes(normalizedSearch))) continue;
      const message = this.toAutomaticInboxMessage(row, 'automation:' + phone);
      if (!message) continue;
      if (!latestByPhone.has(phone)) latestByPhone.set(phone, message);
      if (latestByPhone.size >= 70) break;
    }

    if (!latestByPhone.size) return [];

    // Real chat sessions must win over synthetic display-only timelines.
    // Checking company-owned sessions here avoids duplicate chat entries.
    const phones = Array.from(latestByPhone.keys());
    const candidates = Array.from(new Set(
      phones.flatMap((phone) => this.automationPhoneCandidates(phone)),
    ));
    const { data: sessions, error: sessionsError } = await client
      .from('conversation_sessions')
      .select('customer_phone')
      .eq('company_id', profile.id)
      .neq('attention_status', 'closed')
      .in('customer_phone', candidates)
      .limit(500);

    if (sessionsError) {
      console.error('[MW1][inbox] No se pudo verificar chats existentes:', sessionsError.message);
      return [];
    }
    const existingPhones = new Set(
      (sessions ?? []).map((row) => this.normalizePhone(row.customer_phone || '').slice(-10)),
    );

    const visiblePhones = phones.filter(
      (phone) => !existingPhones.has(phone.slice(-10)),
    ).slice(0, 30);
    const contacts = await this.getContactsByPhones(profile.id, visiblePhones);
    return visiblePhones.map((phone) => {
      const lastMessage = latestByPhone.get(phone)!;
      const session = this.automaticHistorySession(
        profile.id, phone, lastMessage.createdAt || new Date().toISOString(),
      );
      return {
        ...session,
        contact: contacts.get(phone) ?? null,
        lastMessage,
      };
    });
  }

  async getAutomaticOnlyInboxConversation(
    companySlug: string,
    virtualSessionId: string,
    after = '',
    before = '',
    messageLimitInput = '',
  ): Promise<InboxConversation | null> {
    const match = /^automation:(\d{10,16})$/.exec(virtualSessionId);
    if (!match) return null;

    const profile = await this.getCompanyProfile(companySlug);
    const phone = match[1];
    const client = this.supabaseService.getClient();
    let query = client
      .from('automation_executions')
      .select('id, automation_key, recipient, status, sent_at, created_at, provider_message_id, error_message, payload')
      .eq('company_id', profile.id)
      .eq('channel', 'whatsapp')
      .in('recipient', this.automationPhoneCandidates(phone))
      .in('status', ['sent', 'failed', 'running']);

    if (after && !Number.isNaN(Date.parse(after))) {
      query = query.gte('created_at', after);
    }
    if (before && !Number.isNaN(Date.parse(before))) {
      query = query.lt('created_at', before);
    }
    const parsedLimit = Number.parseInt(messageLimitInput, 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(200, Math.max(20, parsedLimit))
      : 120;
    const { data: rows, error } = await query
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      throw new Error('No se pudo consultar el historial automático: ' + error.message);
    }

    const seen = new Set<string>();
    const messages: InboxMessage[] = [];
    for (const row of rows ?? []) {
      const message = this.toAutomaticInboxMessage(row, virtualSessionId);
      if (!message || !message.providerMessageId ||
          seen.has(message.providerMessageId)) continue;
      seen.add(message.providerMessageId);
      messages.push(message);
    }
    if (!messages.length) {
      throw new Error('No hay notificaciones WhatsApp enviadas para este cliente.');
    }
    messages.sort((a, b) =>
      Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''),
    );
    const lastMessage = messages[messages.length - 1];
    const session = this.automaticHistorySession(
      profile.id, phone, lastMessage.createdAt || new Date().toISOString(),
    );
    const contacts = await this.getContactsByPhones(profile.id, [phone]);
    return {
      company: { id: profile.id, slug: profile.slug, name: profile.name },
      session,
      contact: contacts.get(phone) ?? null,
      messages,
    };
  }

  async getInboxConversation(
    companySlug: string,
    sessionId: string,
    afterCreatedAt = '',
    beforeCreatedAt = '',
    messageLimitInput = '',
  ): Promise<InboxConversation> {
    const profile = await this.getCompanyProfile(companySlug);
    const id = sessionId.trim();

    if (!id) {
      throw new Error('Falta el identificador de la conversación.');
    }

    const client = this.supabaseService.getClient();
    const { data: sessionRow, error: sessionError } = await client
      .from('conversation_sessions')
      .select(INBOX_SESSION_FIELDS)
      .eq('last_customer.company_id', profile.id)
      .eq('last_customer.sender', 'customer')
      .order('created_at', { ascending: false, referencedTable: 'last_customer' })
      .limit(1, { referencedTable: 'last_customer' })
      .eq('id', id)
      .eq('company_id', profile.id)
      .maybeSingle();

    if (sessionError) {
      throw new Error(
        `No se pudo consultar la conversación: ${sessionError.message}`,
      );
    }

    if (!sessionRow) {
      throw new Error('La conversación no existe para esta empresa.');
    }

    const session = this.toSession(sessionRow);
    const normalizedPhone =
      this.normalizePhone(session.customerPhone);
    const localPhone =
      normalizedPhone.length > 10
        ? normalizedPhone.slice(-10)
        : normalizedPhone;

    const phoneCandidates = Array.from(
      new Set(
        [
          normalizedPhone,
          `+${normalizedPhone}`,
          localPhone,
          `+${localPhone}`,
        ].filter(Boolean),
      ),
    );

    const { data: relatedSessionRows, error: relatedSessionsError } =
      await client
        .from('conversation_sessions')
        .select('id, customer_phone')
        .eq('company_id', profile.id)
        .in('customer_phone', phoneCandidates);

    if (relatedSessionsError) {
      throw new Error(
        `No se pudieron consultar las sesiones relacionadas: ${relatedSessionsError.message}`,
      );
    }

    const relatedSessionIds = Array.from(
      new Set(
        [
          id,
          ...(relatedSessionRows ?? [])
            .filter((row: any) => {
              const rowPhone =
                typeof row.customer_phone === 'string'
                  ? this.normalizePhone(row.customer_phone)
                  : '';

              return (
                rowPhone === normalizedPhone ||
                rowPhone.slice(-10) === localPhone
              );
            })
            .map((row: any) =>
              typeof row.id === 'string' ? row.id : '',
            )
            .filter(Boolean),
        ],
      ),
    );

    const requestedAfter = afterCreatedAt.trim();
    const requestedBefore = beforeCreatedAt.trim();

    const validAfter =
      requestedAfter && !Number.isNaN(Date.parse(requestedAfter))
        ? requestedAfter
        : '';

    const validBefore =
      requestedBefore && !Number.isNaN(Date.parse(requestedBefore))
        ? requestedBefore
        : '';

    const parsedMessageLimit =
      Number.parseInt(messageLimitInput.trim(), 10);

    const safeMessageLimit =
      Number.isFinite(parsedMessageLimit) && parsedMessageLimit > 0
        ? Math.min(Math.max(parsedMessageLimit, 20), 200)
        : 0;

    const messageFields =
      'id, session_id, message, sender, author_type, message_type, message_metadata, media_mime_type, media_storage_path, media_voice, provider_message_id, status, provider_error, reply_to_provider_message_id, reply_to_message, message_source, source_name, created_at';

    let messagesQuery = client
      .from('conversations')
      .select(messageFields)
      .in('session_id', relatedSessionIds);

    if (validAfter) {
      messagesQuery = messagesQuery
        .gte('created_at', validAfter)
        .order('created_at', { ascending: true });
    } else {
      if (validBefore) {
        messagesQuery = messagesQuery.lt(
          'created_at',
          validBefore,
        );
      }

      messagesQuery = messagesQuery.order(
        'created_at',
        { ascending: false },
      );

      if (safeMessageLimit > 0) {
        messagesQuery = messagesQuery.limit(
          safeMessageLimit,
        );
      }
    }

    const {
      data: messageRows,
      error: messageError,
    } = await messagesQuery;

    if (messageError) {
      throw new Error(
        `No se pudo consultar el historial completo: ${messageError.message}`,
      );
    }

    const orderedMessageRows =
      validAfter
        ? (messageRows ?? [])
        : [...(messageRows ?? [])].reverse();

    // Display confirmed WhatsApp automation activity in the existing inbox.
    // This is read-only: never insert fake customer messages or trigger sends.
    // Manual template sends already live in conversations and are deduplicated.
    let automationQuery = client
      .from('automation_executions')
      .select('id, automation_key, status, sent_at, created_at, provider_message_id, error_message, payload')
      .eq('company_id', profile.id)
      .eq('channel', 'whatsapp')
      .in('recipient', phoneCandidates)
      .in('status', ['running', 'sent', 'failed']);

    if (validAfter) {
      automationQuery = automationQuery.gte('created_at', validAfter);
    }
    if (validBefore) {
      automationQuery = automationQuery.lt('created_at', validBefore);
    }

    const { data: automationRows, error: automationError } =
      await automationQuery
        .order('created_at', { ascending: false })
        .limit(safeMessageLimit || 100);

    // A misconfigured/missing optional automation table must not take down
    // the human inbox. Delivery tracking failures stay visible in server logs.
    if (automationError) {
      console.error(
        '[MW1][inbox] No se pudo consultar el historial de plantillas:',
        automationError.message,
      );
    }

    const manualMessages = orderedMessageRows.map((row) => this.toInboxMessage(row));
    const knownProviderIds = new Set(
      manualMessages
        .map((message) => message.providerMessageId)
        .filter((value): value is string => Boolean(value)),
    );
    const automaticMessages: InboxMessage[] = [];
    for (const row of automationError ? [] : (automationRows ?? [])) {
      const item = this.toAutomaticInboxMessage(row, id);
      if (!item || !item.providerMessageId ||
          knownProviderIds.has(item.providerMessageId)) continue;
      knownProviderIds.add(item.providerMessageId);
      automaticMessages.push(item);
    }

    const messages = [...manualMessages, ...automaticMessages]
      .sort((left, right) =>
        Date.parse(left.createdAt || '') - Date.parse(right.createdAt || ''),
      );

    const contactsByPhone = await this.getContactsByPhones(
      profile.id,
      [session.customerPhone],
    );

    return {
      company: { id: profile.id, slug: profile.slug, name: profile.name },
      session,
      contact: contactsByPhone.get(session.customerPhone) ?? null,
      messages,
    };
  }

  async getRecentMessagesForAi(
    sessionId: string,
    limit = 14,
  ): Promise<
    Array<{
      sender: string;
      authorType: string;
      message: string;
      messageType: string;
      mediaMimeType: string | null;
      createdAt: string | null;
    }>
  > {
    const id = sessionId.trim();
    const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 30);

    if (!id) {
      return [];
    }

    const { data, error } = await this.supabaseService
      .getClient()
      .from('conversations')
      .select(
        'sender, author_type, message, message_type, media_mime_type, created_at',
      )
      .eq('session_id', id)
      .order('created_at', { ascending: false })
      .limit(safeLimit);

    if (error) {
      throw new Error(
        `No se pudo consultar el contexto reciente: ${error.message}`,
      );
    }

    return (data ?? [])
      .reverse()
      .map((row) => ({
        sender: typeof row.sender === 'string' ? row.sender : '',
        authorType:
          typeof row.author_type === 'string' ? row.author_type : '',
        message: typeof row.message === 'string' ? row.message : '',
        messageType:
          typeof row.message_type === 'string' ? row.message_type : 'text',
        mediaMimeType:
          typeof row.media_mime_type === 'string'
            ? row.media_mime_type
            : null,
        createdAt:
          typeof row.created_at === 'string' ? row.created_at : null,
      }));
  }

  async persistIncomingMedia(input: {
    companyId: string;
    sessionId: string;
    mediaId: string;
    providerMessageId?: string | null;
    buffer: Buffer;
    mimeType: string;
    filename?: string | null;
  }): Promise<string> {
    const cleanMime =
      input.mimeType.split(';')[0].trim().toLowerCase() ||
      'application/octet-stream';
    const extensionByMime: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'audio/ogg': 'ogg',
      'audio/mpeg': 'mp3',
      'audio/mp4': 'm4a',
      'audio/aac': 'aac',
      'video/mp4': 'mp4',
      'video/3gpp': '3gp',
      'application/pdf': 'pdf',
      'text/plain': 'txt',
      'application/msword': 'doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
      'application/vnd.ms-excel': 'xls',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    };
    const fallbackExtension = extensionByMime[cleanMime] || 'bin';
    const rawFilename = input.filename?.trim() || `media.${fallbackExtension}`;
    const safeFilename = rawFilename
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120) || `media.${fallbackExtension}`;
    const identity =
      input.providerMessageId?.trim() ||
      input.mediaId.trim() ||
      `${Date.now()}`;
    const safeIdentity = identity.replace(/[^a-zA-Z0-9_-]+/g, '-');
    const storagePath =
      `${input.companyId}/${input.sessionId}/${safeIdentity}-${safeFilename}`;

    const client = this.supabaseService.getClient();
    const { error: uploadError } = await client.storage
      .from('chatpro-media')
      .upload(storagePath, input.buffer, {
        contentType: cleanMime,
        upsert: true,
      });

    if (uploadError) {
      throw new Error(
        `No se pudo guardar el archivo permanente: ${uploadError.message}`,
      );
    }

    let update = client
      .from('conversations')
      .update({ media_storage_path: storagePath })
      .eq('company_id', input.companyId)
      .eq('session_id', input.sessionId)
      .eq('media_id', input.mediaId);

    if (input.providerMessageId?.trim()) {
      update = update.eq(
        'provider_message_id',
        input.providerMessageId.trim(),
      );
    }

    const { error: updateError } = await update;

    if (updateError) {
      await client.storage.from('chatpro-media').remove([storagePath]);
      throw new Error(
        `No se pudo vincular el archivo al mensaje: ${updateError.message}`,
      );
    }

    return storagePath;
  }

  private automationSourceName(eventKey: string): string {
    const labels: Record<string, string> = {
      abandoned_cart_step_1: 'Carrito abandonado',
      abandoned_cart_step_2: 'Recordatorio de carrito',
      abandoned_cart_step_3: 'Último recordatorio de carrito',
      order_confirmation: 'Confirmación de pedido',
      order_created: 'Confirmación de pedido',
      order_paid: 'Pago confirmado',
      order_fulfilled: 'Pedido enviado',
      order_shipped: 'Pedido enviado',
      payment_pending: 'Pago pendiente',
      payment_reminder: 'Recordatorio de pago',
    };

    return labels[eventKey] || eventKey
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (character) => character.toUpperCase());
  }

  private async resolveReplyContext(input: {
    companyId: string;
    replyToProviderMessageId: string;
  }): Promise<{
    replyToMessage: string | null;
    messageSource: string | null;
    sourceName: string | null;
  }> {
    const providerId = input.replyToProviderMessageId.trim();

    if (!providerId) {
      return {
        replyToMessage: null,
        messageSource: null,
        sourceName: null,
      };
    }

    const client = this.supabaseService.getClient();

    const { data: original } = await client
      .from('conversations')
      .select('message, message_source, source_name')
      .eq('company_id', input.companyId)
      .eq('provider_message_id', providerId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (original) {
      return {
        replyToMessage:
          typeof original.message === 'string' &&
          original.message.trim()
            ? original.message.trim().slice(0, 600)
            : null,
        messageSource:
          typeof original.message_source === 'string' &&
          original.message_source.trim()
            ? original.message_source
            : 'message',
        sourceName:
          typeof original.source_name === 'string' &&
          original.source_name.trim()
            ? original.source_name
            : null,
      };
    }

    const { data: automation } = await client
      .from('automation_executions')
      .select('event_key, automation_key, payload')
      .eq('company_id', input.companyId)
      .eq('provider_message_id', providerId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!automation) {
      return {
        replyToMessage: null,
        messageSource: 'message',
        sourceName: null,
      };
    }

    const eventKey =
      typeof automation.event_key === 'string'
        ? automation.event_key.trim()
        : '';

    const automationKey =
      typeof automation.automation_key === 'string'
        ? automation.automation_key.trim()
        : '';

    const sourceName =
      this.automationSourceName(eventKey || automationKey);

    return {
      replyToMessage: sourceName,
      messageSource: 'automation',
      sourceName,
    };
  }

  async applyProviderMessageStatus(input: {
    messageId: string;
    status: string;
    error?: string | null;
  }): Promise<boolean> {
    const messageId = input.messageId?.trim();
    const incomingStatus = input.status?.trim().toLowerCase();

    if (!messageId || !incomingStatus) {
      return false;
    }

    const allowed = new Set([
      'sent',
      'delivered',
      'read',
      'failed',
    ]);

    if (!allowed.has(incomingStatus)) {
      return false;
    }

    const client = this.supabaseService.getClient();

    const { data: current, error: readError } = await client
      .from('conversations')
      .select('id,status')
      .eq('provider_message_id', messageId)
      .maybeSingle();

    if (readError) {
      throw new Error(
        `No se pudo consultar el mensaje enviado: ${readError.message}`,
      );
    }

    if (!current?.id) {
      return false;
    }

    const currentStatus =
      typeof current.status === 'string'
        ? current.status.trim().toLowerCase()
        : '';

    const rank: Record<string, number> = {
      sent: 1,
      delivered: 2,
      read: 3,
    };

    // "failed" siempre debe conservarse porque revela un problema real.
    // Para estados exitosos evitamos retroceder read -> delivered -> sent.
    if (
      incomingStatus !== 'failed' &&
      currentStatus !== 'failed' &&
      (rank[incomingStatus] ?? 0) < (rank[currentStatus] ?? 0)
    ) {
      return true;
    }

    const providerError =
      incomingStatus === 'failed'
        ? input.error?.trim().slice(0, 900) || 'Meta reportó que el mensaje no pudo entregarse.'
        : null;

    const { error: updateError } = await client
      .from('conversations')
      .update({
        status: incomingStatus,
        provider_error: providerError,
      })
      .eq('id', current.id);

    if (updateError) {
      throw new Error(
        `No se pudo actualizar el estado del mensaje: ${updateError.message}`,
      );
    }

    return true;
  }

  async hasPreviousAssistantIdentityMention(
    companyId: string,
    customerPhone: string,
    assistantName: string,
  ): Promise<boolean> {
    const normalizedCustomerPhone =
      this.normalizePhone(customerPhone);
    const identity = assistantName.trim();

    if (!normalizedCustomerPhone || !identity) {
      return false;
    }

    const escapedIdentity = identity
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');

    const { data, error } = await this.supabaseService
      .getClient()
      .from('conversations')
      .select('id')
      .eq('company_id', companyId)
      .eq('customer_phone', normalizedCustomerPhone)
      .eq('author_type', 'ai')
      .ilike('message', `%${escapedIdentity}%`)
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `No se pudo verificar si el asistente ya había presentado su identidad: ${error.message}`,
      );
    }

    return Boolean(data?.id);
  }

  async saveMessage(input: SaveMessageInput): Promise<'saved' | 'duplicate'> {
    const customerPhone = this.normalizePhone(input.customerPhone);

    if (!customerPhone) {
      throw new Error('El mensaje no tiene un teléfono de cliente válido.');
    }

    const providerMessageId = input.providerMessageId?.trim() || null;
    const replyToProviderMessageId =
      input.replyToProviderMessageId?.trim() || null;

    const resolvedReply =
      replyToProviderMessageId
        ? await this.resolveReplyContext({
            companyId: input.companyId,
            replyToProviderMessageId,
          })
        : {
            replyToMessage: null,
            messageSource: null,
            sourceName: null,
          };

    const authorType =
      input.authorType ?? (input.sender === 'customer' ? 'customer' : 'ai');

    const { error } = await this.supabaseService
      .getClient()
      .from('conversations')
      .insert({
        company_id: input.companyId,
        session_id: input.sessionId,
        customer_phone: customerPhone,
        message: input.message,
        sender: input.sender,
        author_type: authorType,
        message_type: input.messageType ?? 'text',
        message_metadata: input.messageMetadata ?? null,
        status: input.sender === 'customer' ? 'received' : 'sent',
        ai_response: input.aiResponse ?? null,
        provider_message_id: providerMessageId,
        reply_to_provider_message_id:
          replyToProviderMessageId,
        reply_to_message:
          input.replyToMessage?.trim().slice(0, 600) ||
          resolvedReply.replyToMessage,
        message_source:
          input.messageSource?.trim().slice(0, 80) ||
          resolvedReply.messageSource,
        source_name:
          input.sourceName?.trim().slice(0, 180) ||
          resolvedReply.sourceName,
        media_id: input.mediaId?.trim() || null,
        media_mime_type: input.mediaMimeType?.trim() || null,
        media_storage_path: input.mediaStoragePath?.trim() || null,
        media_filename: input.mediaFilename?.trim() || null,
        media_voice: input.mediaVoice === true,
      });

    if (error) {
      if (providerMessageId && error.code === '23505') {
        return 'duplicate';
      }

      throw new Error(`No se pudo guardar el mensaje: ${error.message}`);
    }

    await this.conversationEventsService.record({
      companyId: input.companyId,
      sessionId: input.sessionId,
      customerPhone: input.customerPhone,
      eventType:
        authorType === 'customer'
          ? 'customer_message'
          : authorType === 'advisor'
            ? 'advisor_message'
            : 'ai_message',
      eventSource:
        authorType === 'customer'
          ? 'customer'
          : authorType === 'advisor'
            ? 'advisor'
            : 'ai',
      metadata: {
        message_type: input.messageType ?? 'text',
        message_source: input.messageSource ?? null,
        source_name: input.sourceName ?? null,
      },
    });

    if (input.sender === 'assistant' && authorType === 'ai') {
      try {
        const client = this.supabaseService.getClient();

        const { data: sessionRow } = await client
          .from('conversation_sessions')
          .select(
            'attention_status, context, pending_count, pending_since',
          )
          .eq('id', input.sessionId)
          .eq('company_id', input.companyId)
          .maybeSingle();

        const context =
          sessionRow?.context &&
          typeof sessionRow.context === 'object' &&
          !Array.isArray(sessionRow.context)
            ? sessionRow.context as Record<string, unknown>
            : {};

        const handoff =
          context.handoff &&
          typeof context.handoff === 'object' &&
          !Array.isArray(context.handoff)
            ? context.handoff as Record<string, unknown>
            : null;

        const handoffPending =
          handoff &&
          typeof handoff.status === 'string' &&
          handoff.status.startsWith('pending');

        const humanAttention =
          sessionRow?.attention_status === 'waiting' ||
          sessionRow?.attention_status === 'human';

        if (handoffPending && humanAttention) {
          const currentPending = Number(sessionRow?.pending_count ?? 0);
          const existingPendingSince =
            typeof sessionRow?.pending_since === 'string' &&
            sessionRow.pending_since.trim()
              ? sessionRow.pending_since
              : null;

          await client
            .from('conversation_sessions')
            .update({
              pending_count: Math.max(1, currentPending),
              pending_since:
                existingPendingSince ?? new Date().toISOString(),
            })
            .eq('id', input.sessionId)
            .eq('company_id', input.companyId);
        }
      } catch (handoffPendingError) {
        console.error(
          `No se pudo conservar la alerta de transferencia de la sesión ${input.sessionId}:`,
          handoffPendingError,
        );
      }
    }

    if (input.sender === 'customer' && authorType === 'customer') {
      try {
        const notification =
          await this.pushNotificationService.notifyAssignedAdvisorForIncomingMessage(
            {
              companyId: input.companyId,
              sessionId: input.sessionId,
              customerPhone: input.customerPhone,
              message: input.message,
            },
          );

        if (notification.sent > 0) {
          console.log(
            `Notificación enviada al asesor asignado de la sesión ${input.sessionId}.`,
          );
        }
      } catch (notificationError) {
        console.error(
          `No se pudo notificar el mensaje entrante de la sesión ${input.sessionId}:`,
          notificationError,
        );
      }
    }

    return 'saved';
  }

  private async upsertContact(
    companyId: string,
    input: {
      phone: string;
      displayName?: string;
      primaryChannel?: 'whatsapp' | 'instagram' | 'messenger' | 'manual';
      tags?: string[];
      notes?: string;
      firstSeenAt?: string;
      lastActivityAt?: string;
    },
  ): Promise<ContactRecord> {
    const phone = this.normalizePhone(input.phone);

    if (!phone) {
      throw new Error('El contacto no tiene un teléfono válido.');
    }

    const client = this.supabaseService.getClient();
    const { data: existing, error: findError } = await client
      .from('contacts')
      .select(
        'id, company_id, phone, display_name, primary_channel, tags, notes, first_seen_at, last_activity_at',
      )
      .eq('company_id', companyId)
      .eq('phone', phone)
      .maybeSingle();

    if (findError) {
      throw new Error(`No se pudo consultar el contacto: ${findError.message}`);
    }

    const now = new Date().toISOString();
    const payload = {
      company_id: companyId,
      phone,
      display_name:
        input.displayName === undefined
          ? existing?.display_name ?? null
          : input.displayName.trim() || null,
      primary_channel:
        input.primaryChannel ?? existing?.primary_channel ?? 'whatsapp',
      tags:
        input.tags === undefined
          ? this.toTags(existing?.tags)
          : this.toTags(input.tags),
      notes:
        input.notes === undefined
          ? typeof existing?.notes === 'string'
            ? existing.notes
            : ''
          : input.notes.trim(),
      first_seen_at:
        existing?.first_seen_at ?? input.firstSeenAt ?? now,
      last_activity_at:
        input.lastActivityAt ??
        existing?.last_activity_at ??
        now,
      updated_at: now,
    };

    const result = existing?.id
      ? await client
          .from('contacts')
          .update(payload)
          .eq('id', existing.id)
          .select(
            'id, company_id, phone, display_name, primary_channel, tags, notes, first_seen_at, last_activity_at',
          )
          .single()
      : await client
          .from('contacts')
          .insert(payload)
          .select(
            'id, company_id, phone, display_name, primary_channel, tags, notes, first_seen_at, last_activity_at',
          )
          .single();

    if (result.error || !result.data) {
      throw new Error(
        `No se pudo guardar el contacto: ${result.error?.message ?? 'respuesta vacía'}`,
      );
    }

    return this.toContact(result.data);
  }

  private async getContactsByPhones(
    companyId: string,
    phones: string[],
  ): Promise<Map<string, ContactRecord>> {
    if (!phones.length) {
      return new Map();
    }

    const normalizedRequested = phones
      .map((phone) => ({
        original: phone,
        normalized: this.normalizePhone(phone),
      }))
      .filter((item) => Boolean(item.normalized));

    const candidates = Array.from(
      new Set(
        normalizedRequested.flatMap((item) => {
          const local =
            item.normalized.length > 10
              ? item.normalized.slice(-10)
              : item.normalized;

          return [
            item.normalized,
            `+${item.normalized}`,
            local,
            `+${local}`,
          ];
        }),
      ),
    );

    if (!candidates.length) {
      return new Map();
    }

    const { data, error } = await this.supabaseService
      .getClient()
      .from('contacts')
      .select(
        'id, company_id, phone, display_name, primary_channel, tags, notes, first_seen_at, last_activity_at',
      )
      .eq('company_id', companyId)
      .in('phone', candidates);

    if (error) {
      throw new Error(
        `No se pudieron consultar los contactos: ${error.message}`,
      );
    }

    const contacts = (data ?? []).map((row) =>
      this.toContact(row),
    );

    const byCanonicalPhone =
      new Map<string, ContactRecord>();

    for (const contact of contacts) {
      const normalized =
        this.normalizePhone(contact.phone);

      const canonical =
        normalized.length > 10
          ? normalized.slice(-10)
          : normalized;

      const current = byCanonicalPhone.get(canonical);

      if (
        !current ||
        (
          !current.displayName &&
          Boolean(contact.displayName)
        )
      ) {
        byCanonicalPhone.set(canonical, contact);
      }
    }

    const result = new Map<string, ContactRecord>();

    for (const item of normalizedRequested) {
      const canonical =
        item.normalized.length > 10
          ? item.normalized.slice(-10)
          : item.normalized;

      const contact =
        byCanonicalPhone.get(canonical);

      if (contact) {
        result.set(item.original, contact);
      }
    }

    return result;
  }

  private toContact(value: unknown): ContactRecord {
    const row =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};

    const channel =
      row.primary_channel === 'instagram' ||
      row.primary_channel === 'messenger' ||
      row.primary_channel === 'manual'
        ? row.primary_channel
        : 'whatsapp';

    return {
      id: typeof row.id === 'string' ? row.id : '',
      companyId: typeof row.company_id === 'string' ? row.company_id : '',
      phone: typeof row.phone === 'string' ? row.phone : '',
      displayName:
        typeof row.display_name === 'string' && row.display_name.trim()
          ? row.display_name.trim()
          : null,
      primaryChannel: channel,
      tags: this.toTags(row.tags),
      notes: typeof row.notes === 'string' ? row.notes : '',
      firstSeenAt:
        typeof row.first_seen_at === 'string' ? row.first_seen_at : null,
      lastActivityAt:
        typeof row.last_activity_at === 'string' ? row.last_activity_at : null,
    };
  }

  private toTags(value: unknown): string[] {
    const source = Array.isArray(value) ? value : [];
    const unique = new Set<string>();

    for (const item of source) {
      if (typeof item !== 'string') {
        continue;
      }

      const clean = item.trim().replace(/\s+/g, ' ').slice(0, 40);

      if (clean) {
        unique.add(clean);
      }
    }

    return Array.from(unique).slice(0, 15);
  }

  private normalizePhone(value: string): string {
    return value.trim().replace(/\D/g, '');
  }

  private async updateAttention(
    sessionId: string,
    changes: Record<string, unknown>,
    preserveHuman = false,
  ): Promise<ConversationSession> {
    const now = new Date().toISOString();

    let query = this.supabaseService
      .getClient()
      .from('conversation_sessions')
      .update({
        ...changes,
        updated_at: now,
      })
      .eq('id', sessionId);
    if (preserveHuman) query = query.neq('attention_status', 'human');
    const { data, error } = await query.select(SESSION_FIELDS).maybeSingle();

    if (!error && !data && preserveHuman) return this.getSessionById(sessionId);

    if (error || !data) {
      throw new Error(
        `No se pudo cambiar el estado de la conversación: ${
          error?.message ?? 'respuesta vacía'
        }`,
      );
    }

    return this.toSession(data);
  }

  private normalizeStatusFilter(status: string): AttentionStatus | null {
    const clean = status.trim().toLowerCase();

    if (
      clean === 'ai' ||
      clean === 'waiting' ||
      clean === 'human' ||
      clean === 'closed'
    ) {
      return clean;
    }

    return null;
  }

  private buildClientSummary(
    session: ConversationSession,
    messages: InboxMessage[],
    contact: ContactRecord | null = null,
  ): ClientSummary {
    const firstMessage = messages[0] ?? null;
    const lastMessage = messages[messages.length - 1] ?? null;

    return {
      customerPhone: session.customerPhone,
      contact,
      firstMessageAt: firstMessage?.createdAt ?? null,
      lastMessageAt: session.lastMessageAt,
      attentionStatus: session.attentionStatus,
      assignedToUserId: session.assignedToUserId,
      assignedToName: session.assignedToName,
      totalMessages: messages.length,
      lastMessage,
    };
  }

  private toSession(session: unknown): ConversationSession {
    if (
      !session ||
      typeof session !== 'object' ||
      Array.isArray(session)
    ) {
      throw new Error('La sesión recibida no tiene un formato válido.');
    }

    const row = session as Record<string, unknown>;

    const id =
      typeof row.id === 'string' ? row.id.trim() : '';
    const companyId =
      typeof row.company_id === 'string'
        ? row.company_id.trim()
        : '';
    const customerPhone =
      typeof row.customer_phone === 'string'
        ? row.customer_phone.trim()
        : '';

    if (!id || !companyId || !customerPhone) {
      throw new Error('La sesión recibida no tiene los datos requeridos.');
    }

    const inboundRows = Array.isArray(row.last_customer) ? row.last_customer : undefined;
    const lastInbound = inboundRows?.[0] as { created_at?: unknown } | undefined;

    return {
      id,
      companyId,
      customerPhone,
      ...(inboundRows ? {
        lastCustomerMessageAt: typeof lastInbound?.created_at === 'string'
          ? lastInbound.created_at : null,
      } : {}),
      stage:
        typeof row.stage === 'string' && row.stage.trim()
          ? row.stage
          : 'main',
      context: this.toJsonObject(row.context),
      lastMessageAt:
        typeof row.last_message_at === 'string' &&
        row.last_message_at.trim()
          ? row.last_message_at
          : new Date(0).toISOString(),
      pendingCount:
        typeof row.pending_count === 'number' &&
        Number.isFinite(row.pending_count)
          ? Math.max(0, Math.trunc(row.pending_count))
          : 0,
      pendingSince:
        typeof row.pending_since === 'string' && row.pending_since.trim()
          ? row.pending_since
          : null,
      attentionStatus: this.toAttentionStatus(
        row.attention_status,
      ),
      assignedToUserId:
        typeof row.assigned_to_user_id === 'string' &&
        row.assigned_to_user_id.trim()
          ? row.assigned_to_user_id
          : null,
      assignedToName:
        typeof row.assigned_to_name === 'string' &&
        row.assigned_to_name.trim()
          ? row.assigned_to_name
          : null,
      takenAt:
        typeof row.taken_at === 'string' && row.taken_at.trim()
          ? row.taken_at
          : null,
      closedAt:
        typeof row.closed_at === 'string' && row.closed_at.trim()
          ? row.closed_at
          : null,
    };
  }

  private toInboxMessage(message: {
    id?: string | null;
    session_id: string;
    message: string;
    sender: string;
    author_type?: string | null;
    message_type?: string | null;
    message_metadata?: unknown;
    media_mime_type?: string | null;
    media_storage_path?: string | null;
    media_voice?: boolean | null;
    provider_message_id?: string | null;
    status?: string | null;
    provider_error?: string | null;
    reply_to_provider_message_id?: string | null;
    reply_to_message?: string | null;
    message_source?: string | null;
    source_name?: string | null;
    created_at?: string | null;
  }): InboxMessage {
    const authorType =
      message.author_type === 'advisor' ||
      message.author_type === 'ai' ||
      message.author_type === 'customer'
        ? message.author_type
        : message.sender === 'customer'
          ? 'customer'
          : 'ai';

    return {
      id: message.id ?? null,
      sessionId: message.session_id,
      message: message.message,
      sender: message.sender,
      authorType,
      messageType:
        message.message_type === 'audio'
          ? 'audio'
          : message.message_type === 'image'
            ? 'image'
            : message.message_type === 'video'
              ? 'video'
              : message.message_type === 'document'
                ? 'document'
                : message.message_type === 'location'
                  ? 'location'
                  : 'text',
      messageMetadata:
        message.message_metadata &&
        typeof message.message_metadata === 'object' &&
        !Array.isArray(message.message_metadata)
          ? message.message_metadata as JsonObject
          : null,
      mediaMimeType:
        typeof message.media_mime_type === 'string' &&
        message.media_mime_type.trim()
          ? message.media_mime_type
          : null,
      mediaStoragePath:
        typeof message.media_storage_path === 'string' &&
        message.media_storage_path.trim()
          ? message.media_storage_path
          : null,
      mediaVoice: message.media_voice === true,
      providerMessageId:
        typeof message.provider_message_id === 'string' &&
        message.provider_message_id.trim()
          ? message.provider_message_id
          : null,
      deliveryStatus: typeof message.status === 'string' ? message.status : null,
      providerError: typeof message.provider_error === 'string' ? message.provider_error : null,
      replyToProviderMessageId:
        typeof message.reply_to_provider_message_id === 'string' &&
        message.reply_to_provider_message_id.trim()
          ? message.reply_to_provider_message_id
          : null,
      replyToMessage:
        typeof message.reply_to_message === 'string' &&
        message.reply_to_message.trim()
          ? message.reply_to_message
          : null,
      messageSource:
        typeof message.message_source === 'string' &&
        message.message_source.trim()
          ? message.message_source
          : null,
      sourceName:
        typeof message.source_name === 'string' &&
        message.source_name.trim()
          ? message.source_name
          : null,
      createdAt: message.created_at ?? null,
    };
  }

  private toAttentionStatus(value: unknown): AttentionStatus {
    if (value === 'waiting' || value === 'human' || value === 'closed') {
      return value;
    }

    return 'ai';
  }

  private normalizeCartRecovery(value: unknown): JsonObject {
    const source =
      value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};

    const result: JsonObject = {};

    const fallbackMessage =
      typeof source.fallbackMessage === 'string'
        ? source.fallbackMessage.trim().slice(0, 2000)
        : '';

    if (fallbackMessage) {
      result.fallback_message = fallbackMessage;
    }

    const defaultCountryCode =
      typeof source.defaultCountryCode === 'string'
        ? source.defaultCountryCode.replace(/\D/g, '').slice(0, 4)
        : '';

    if (defaultCountryCode) {
      result.default_country_code = defaultCountryCode;
    }

    const replyContextHours =
      typeof source.replyContextHours === 'number'
        ? source.replyContextHours
        : typeof source.replyContextHours === 'string'
          ? Number(source.replyContextHours)
          : Number.NaN;

    if (
      Number.isInteger(replyContextHours) &&
      replyContextHours >= 1 &&
      replyContextHours <= 168
    ) {
      result.reply_context_hours = replyContextHours;
    }

    if (source.testMode === true) {
      result.test_mode = true;
    } else if (source.testMode === false) {
      result.test_mode = false;
    }

    const testPhonesSource = source.testPhones;
    const testPhones = Array.isArray(testPhonesSource)
      ? testPhonesSource
      : typeof testPhonesSource === 'string'
        ? testPhonesSource.split(/[\n,;]+/)
        : [];

    const cleanedPhones = testPhones
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.replace(/[^0-9+]/g, '').trim())
      .filter(Boolean)
      .slice(0, 50);

    if (cleanedPhones.length) {
      result.test_phones = cleanedPhones;
    }

    return result;
  }

  private normalizeClosingOffers(value: unknown): JsonObject {
    const source = this.toJsonObject(value);

    const clean = (input: unknown, maxLength: number) =>
      typeof input === 'string'
        ? input.trim().slice(0, maxLength)
        : '';

    const numberValue = (
      input: unknown,
      fallback: number,
      min: number,
      max: number,
    ) => {
      const parsed =
        typeof input === 'number'
          ? input
          : typeof input === 'string'
            ? Number(input)
            : Number.NaN;

      return Number.isFinite(parsed) && parsed >= min && parsed <= max
        ? parsed
        : fallback;
    };

    const rawRules = Array.isArray(source.rules) ? source.rules : [];

    const rules = rawRules
      .map((item, index) => {
        const rule = this.toJsonObject(item);

        return {
          id: clean(rule.id, 100) || `offer-${index + 1}`,
          name: clean(rule.name, 200),
          isActive:
            typeof rule.isActive === 'boolean'
              ? rule.isActive
              : rule.is_active !== false,
          trigger: clean(rule.trigger, 100),
          benefit: clean(rule.benefit, 1000),
          code: clean(rule.code, 200),
          startsAt: clean(rule.startsAt ?? rule.starts_at, 100),
          endsAt: clean(rule.endsAt ?? rule.ends_at, 100),
          productScope:
            clean(rule.productScope ?? rule.product_scope, 50) || 'all',
          eligibleProducts: clean(
            rule.eligibleProducts ?? rule.eligible_products,
            5000,
          ),
          eligibleCollections: clean(
            rule.eligibleCollections ?? rule.eligible_collections,
            5000,
          ),
          eligibleCategories: clean(
            rule.eligibleCategories ?? rule.eligible_categories,
            5000,
          ),
          minItems: numberValue(
            rule.minItems ?? rule.min_items,
            0,
            0,
            1000,
          ),
          minMatchingItems: numberValue(
            rule.minMatchingItems ?? rule.min_matching_items,
            0,
            0,
            1000,
          ),
          minSubtotalCop: numberValue(
            rule.minSubtotalCop ?? rule.min_subtotal_cop,
            0,
            0,
            1_000_000_000,
          ),
          cities: clean(rule.cities, 2000),
          paymentMethods: clean(
            rule.paymentMethods ?? rule.payment_methods,
            2000,
          ),
          excludedProducts: clean(
            rule.excludedProducts ?? rule.excluded_products,
            5000,
          ),
          instructions: clean(rule.instructions, 5000),
          maxUsesPerConversation: numberValue(
            rule.maxUsesPerConversation ??
              rule.max_uses_per_conversation,
            1,
            1,
            10,
          ),
          stackable:
            typeof rule.stackable === 'boolean'
              ? rule.stackable
              : false,
        };
      })
      .filter(
        (rule) =>
          rule.name ||
          rule.benefit ||
          rule.code ||
          rule.instructions,
      )
      .slice(0, 50);

    return {
      enabled: source.enabled === true,
      rules,
    };
  }

  private normalizeCommercialFlow(value: unknown): JsonObject {
    const source =
      value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};

    const mapping: Array<[string, string]> = [
      ['welcome_message', 'welcomeMessage'],
      ['area_welcome_message', 'areaWelcomeMessage'],
      ['sales_instructions', 'salesInstructions'],
      ['service_instructions', 'serviceInstructions'],
      ['shipping_instructions', 'shippingInstructions'],
      ['payment_instructions', 'paymentInstructions'],
      ['checkout_instructions', 'checkoutInstructions'],
    ];

    const result: JsonObject = {};

    for (const [storedKey, inputKey] of mapping) {
      const raw = source[inputKey];
      const text = typeof raw === 'string' ? raw.trim() : '';

      if (text) {
        result[storedKey] = text;
      }
    }

    const responseLength =
      typeof source.responseLength === 'string'
        ? source.responseLength.trim().toLowerCase()
        : '';

    result.response_length =
      responseLength === 'balanced' ||
      responseLength === 'detailed'
        ? responseLength
        : 'brief';

    const maxQuestions = Number(source.maxQuestionsPerMessage);

    result.max_questions_per_message =
      Number.isInteger(maxQuestions) &&
      maxQuestions >= 1 &&
      maxQuestions <= 3
        ? maxQuestions
        : 1;

    result.avoid_repetition =
      source.avoidRepetition !== false;
    result.show_restrictions_only_when_relevant =
      source.showRestrictionsOnlyWhenRelevant !== false;
    result.ask_before_showing_catalog =
      source.askBeforeShowingCatalog !== false;

    return result;
  }

  private normalizeKnowledgeBase(value: unknown): JsonObject {
    const source =
      value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};

    const mapping: Array<[string, string]> = [
      ['terms_conditions', 'termsConditions'],
      ['exchanges_returns', 'exchangesReturns'],
      ['warranties', 'warranties'],
      ['policies_faq', 'policiesFaq'],
    ];

    const result: JsonObject = {};

    for (const [storedKey, inputKey] of mapping) {
      const raw = source[inputKey];
      const text = typeof raw === 'string' ? raw.trim() : '';

      if (text) {
        result[storedKey] = text;
      }
    }

    return result;
  }

  private compactHandoffText(
    value: unknown,
    fallback: string,
    maxLength: number,
  ): string {
    const normalized =
      typeof value === 'string'
        ? value
            .replace(/\s+/g, ' ')
            .replace(/^(motivo|resumen|detalle)\s*:\s*/i, '')
            .trim()
        : '';

    if (!normalized) {
      return fallback;
    }

    if (normalized.length <= maxLength) {
      return normalized;
    }

    return `${normalized.slice(0, Math.max(1, maxLength - 1)).trim()}…`;
  }

  private toJsonObject(value: unknown): JsonObject {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as JsonObject;
    }

    return {};
  }
}
