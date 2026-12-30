import { canArchiveAnsweredHumanChat } from './social-inbox-rules';
import { Injectable } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { SupabaseService } from './supabase.service';
import type {
  AttentionStatus,
  ContactRecord,
  InboxConversation,
  InboxMessage,
  InboxSessionSummary,
} from './conversation-memory.service';

type SocialChannel = 'messenger' | 'instagram';

type SocialSessionSummary = InboxSessionSummary & {
  channel: SocialChannel;
  externalCustomerId: string;
  profilePictureUrl: string | null;
  username: string | null;
  contact: ContactRecord | null;
};

@Injectable()
export class MetaSocialInboxService {
  constructor(
    private readonly supabaseService: SupabaseService,
  ) {}

  private async getLastSocialAdvisorActivityAt(
    sessionId: string,
  ): Promise<string | null> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('social_conversations')
      .select('created_at')
      .eq('session_id', sessionId)
      .eq('author_type', 'advisor')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `No se pudo consultar la última actividad del asesor social: ${error.message}`,
      );
    }

    return typeof data?.created_at === 'string'
      ? data.created_at
      : null;
  }

  @Interval(10 * 60 * 1000)
  async closeInactiveHumanSocialConversations(): Promise<void> {
    const cutoff = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const client = this.supabaseService.getClient();
    const { data, error } = await client
      .from('social_conversation_sessions')
      .select('id, company_id, channel, last_message_at')
      .eq('attention_status', 'human')
      .lte('last_message_at', cutoff)
      .order('last_message_at', { ascending: true })
      .limit(500);

    if (error) {
      console.error('[ChatPro][social-human-timeout] No se pudieron consultar chats sociales:', error);
      return;
    }

    let closed = 0;
    for (const row of data ?? []) {
      if (!row?.id || !row.company_id) continue;
      try {
        const { data: lastMessage, error: lastError } = await client
          .from('social_conversations')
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

        // A new customer message changes last_message_at and blocks closure.
        const { data: updated, error: updateError } = await client
          .from('social_conversation_sessions')
          .update({
            attention_status: 'closed',
            assigned_to_user_id: null,
            assigned_to_name: null,
            taken_at: null,
            closed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('id', row.id)
          .eq('company_id', row.company_id)
          .eq('attention_status', 'human')
              .eq('last_message_at', row.last_message_at)
          .select('id');

        if (updateError) throw updateError;
        if (updated?.length) {
          closed += 1;
          console.log(`[ChatPro][social-human-timeout] archivada sesión=${row.id} canal=${row.channel} motivo=última-respuesta-asesor-12h`);
        }
      } catch (closeError) {
        console.error(`[ChatPro][social-human-timeout] Falló sesión=${row.id}:`, closeError);
      }
    }
    if (closed > 0) {
      console.log(`[ChatPro][social-human-timeout] conversaciones archivadas=${closed}`);
    }
  }

  async listSessions(
    companyId: string,
    options: {
      status?: string;
      limit?: number;
      search?: string;
      advisorUserId?: string;
      queueIds?: string[];
      order?:string;
      offset?:number;
      visibility?: {isFullAccess:boolean;userId:string;canViewOwn:boolean;canViewAi:boolean;canViewWaiting:boolean;canViewTeam:boolean;canTakeAi:boolean;canTakeWaiting:boolean;canTakeAll:boolean;canTakeLegacy:boolean;advisorsCanTakeAi:boolean;aiTakeAfterMinutes:number};
    } = {},
  ): Promise<SocialSessionSummary[]> {
    const client = this.supabaseService.getClient();

    const safeLimit = Math.min(
      Math.max(Math.trunc(options.limit ?? 20) || 20, 1),
      50,
    );

    const status = (options.status ?? '').trim();
    const search = (options.search ?? '').trim();
    const advisorUserId =
      (options.advisorUserId ?? '').trim();

    const buildQuery = () => {
    let query = client
      .from('social_conversation_sessions')
      .select(
        [
          'id',
          'company_id',
          'channel',
          'agent_context',
          'external_customer_id',
          'display_name',
          'username',
          'profile_picture_url',
          'inbound_message_count',
          'attention_status',
          'assigned_to_user_id',
          'assigned_to_name',
          'pending_count',
          'pending_since',
          'taken_at',
          'closed_at',
          'last_message_at',
          'created_at',
          'last_customer:social_conversations!social_conversations_session_id_fkey(created_at)',
        ].join(', '),
      )
      .eq('company_id', companyId)
      .eq('last_customer.company_id', companyId)
      .eq('last_customer.sender', 'customer')
      .order('created_at', { ascending: false, referencedTable: 'last_customer' })
      .limit(1, { referencedTable: 'last_customer' })
      .neq('attention_status', 'closed');

    if (
      status === 'ai' ||
      status === 'waiting' ||
      status === 'human'
    ) {
      query = query.eq('attention_status', status);
    }
    if (status === 'waiting') {
      query = query.is('assigned_to_user_id', null);
    }

    if (advisorUserId) {
      query = query.eq(
        'assigned_to_user_id',
        advisorUserId,
      );
    }

    const v=options.visibility;
    if(v&&!v.isFullAccess){
      const conditions:string[]=[];
      if(v.canViewOwn&&v.userId)conditions.push(`assigned_to_user_id.eq.${v.userId}`);
      if(v.canViewTeam||v.canTakeAll)conditions.push('attention_status.eq.human');
      if(v.canViewWaiting||v.canTakeWaiting||v.canTakeAll||v.canTakeLegacy)conditions.push('attention_status.eq.waiting');
      if(v.canViewAi||v.canTakeAi||v.canTakeAll)conditions.push('attention_status.eq.ai');
      else if(v.canTakeLegacy&&v.advisorsCanTakeAi)conditions.push(`and(attention_status.eq.ai,last_message_at.lte.${new Date(Date.now()-Math.max(0,v.aiTakeAfterMinutes)*60000).toISOString()})`);
      query=conditions.length?query.or(conditions.join(',')):query.eq('id','00000000-0000-0000-0000-000000000000');
    }

    if (search) {
      const safeSearch = search
        .replace(/[%(),]/g, ' ')
        .trim();

      if (safeSearch) {
        query = query.or(
          `display_name.ilike.%${safeSearch}%,external_customer_id.ilike.%${safeSearch}%`,
        );
      }
    }

    return query;
    };
    const [recentResult,priorityResult] = await Promise.all([
      buildQuery().order('last_message_at',{ascending:options.order==='oldest'}).order('id',{ascending:true}).limit(safeLimit),
      options.queueIds?.length ? buildQuery().in('id',options.queueIds) : Promise.resolve({data:[],error:null}),
    ]);
    const sessionRows=Array.from(new Map([...(recentResult.data??[]),...(priorityResult.data??[])].map((row:any)=>[row.id,row])).values());
    const sessionError=recentResult.error||priorityResult.error;

    if (sessionError) {
      throw new Error(
        `No se pudieron consultar sesiones sociales: ${sessionError.message}`,
      );
    }

    const rows = sessionRows ?? [];

    if (!rows.length) {
      return [];
    }

    const sessionIds = rows
      .map((row: any) =>
        typeof row.id === 'string' ? row.id : '',
      )
      .filter(Boolean);

    const { data: messageRows, error: messageError } =
      await client
        .from('social_conversations')
        .select(
          'id, session_id, message, sender, author_type, message_type, media_url, provider_message_id, delivery_status, provider_error, created_at',
        )
        .in('session_id', sessionIds)
        .order('created_at', { ascending: false })
        .limit(500);

    if (messageError) {
      throw new Error(
        `No se pudieron consultar mensajes sociales: ${messageError.message}`,
      );
    }

    const lastBySession = new Map<string, InboxMessage>();

    for (const row of messageRows ?? []) {
      const sessionId =
        typeof row.session_id === 'string'
          ? row.session_id
          : '';

      if (!sessionId || lastBySession.has(sessionId)) {
        continue;
      }

      lastBySession.set(
        sessionId,
        this.toInboxMessage(row),
      );
    }

    return rows.map((row: any) => {
      const channel = this.channel(row.channel);

      const externalCustomerId =
        typeof row.external_customer_id === 'string'
          ? row.external_customer_id
          : '';

      const displayName =
        typeof row.display_name === 'string' &&
        row.display_name.trim()
          ? row.display_name.trim()
          : `${channel === 'instagram' ? 'Instagram' : 'Messenger'} ${externalCustomerId.slice(-6)}`;

      const customerPhone =
        `${channel}:${externalCustomerId}`;

      const contact: ContactRecord = {
        id: `social-session:${row.id}`,
        companyId,
        phone: customerPhone,
        displayName,
        primaryChannel: channel,
        tags: [],
        notes: '',
        firstSeenAt:
          typeof row.created_at === 'string'
            ? row.created_at
            : null,
        lastActivityAt:
          typeof row.last_message_at === 'string'
            ? row.last_message_at
            : null,
      };

      return {
        id: String(row.id),
        companyId,
        customerPhone,
        stage: 'social',
        context: {
          ...(row.agent_context?.mw1_attention_tag?{mw1_attention_tag:row.agent_context.mw1_attention_tag}:{}),
          channel,
          externalCustomerId,
          displayName,
          username:
            typeof row.username === 'string'
              ? row.username
              : null,
          profilePictureUrl:
            typeof row.profile_picture_url === 'string'
              ? row.profile_picture_url
              : null,
        },
        lastMessageAt:
          typeof row.last_message_at === 'string'
            ? row.last_message_at
            : new Date().toISOString(),
        lastCustomerMessageAt:
          typeof row.last_customer?.[0]?.created_at === 'string'
            ? row.last_customer[0].created_at : null,
        pendingCount:
          Number(row.pending_count) || 0,
        pendingSince:
          typeof row.pending_since === 'string'
            ? row.pending_since
            : null,
        attentionStatus:
          this.attentionStatus(row.attention_status),
        assignedToUserId:
          typeof row.assigned_to_user_id === 'string'
            ? row.assigned_to_user_id
            : null,
        assignedToName:
          typeof row.assigned_to_name === 'string'
            ? row.assigned_to_name
            : null,
        takenAt:
          typeof row.taken_at === 'string'
            ? row.taken_at
            : null,
        closedAt:
          typeof row.closed_at === 'string'
            ? row.closed_at
            : null,
        lastMessage:
          lastBySession.get(String(row.id)) ?? null,
        channel,
        externalCustomerId,
        profilePictureUrl:
          typeof row.profile_picture_url === 'string'
            ? row.profile_picture_url
            : null,
        username:
          typeof row.username === 'string'
            ? row.username
            : null,
        contact,
      };
    });
  }

  async getConversation(
    company: {
      id: string;
      slug: string;
      name: string;
    },
    sessionIdInput: string,
    afterInput = '',
    beforeInput = '',
    messageLimitInput = '',
  ): Promise<InboxConversation | null> {
    const sessionId = sessionIdInput.trim();

    if (!sessionId) {
      return null;
    }

    const client = this.supabaseService.getClient();

    const { data: row, error: sessionError } =
      await client
        .from('social_conversation_sessions')
        .select(
          [
            'id',
            'company_id',
            'channel',
            'agent_context',
            'external_customer_id',
            'display_name',
            'username',
            'profile_picture_url',
            'attention_status',
            'assigned_to_user_id',
            'assigned_to_name',
            'pending_count',
            'pending_since',
            'taken_at',
            'closed_at',
            'last_message_at',
            'created_at',
            'last_customer:social_conversations!social_conversations_session_id_fkey(created_at)',
          ].join(', '),
        )
        .eq('id', sessionId)
        .eq('company_id', company.id)
        .eq('last_customer.company_id', company.id)
        .eq('last_customer.sender', 'customer')
        .order('created_at', { ascending: false, referencedTable: 'last_customer' })
        .limit(1, { referencedTable: 'last_customer' })
        .maybeSingle();

    if (sessionError) {
      throw new Error(
        `No se pudo consultar la conversación social: ${sessionError.message}`,
      );
    }

    if (!row) {
      return null;
    }

    const socialRow = row as any;

    const channel = this.channel(socialRow.channel);

    const externalCustomerId =
      typeof socialRow.external_customer_id === 'string'
        ? socialRow.external_customer_id
        : '';

    const customerPhone =
      `${channel}:${externalCustomerId}`;

    const displayName =
      typeof socialRow.display_name === 'string' &&
      socialRow.display_name.trim()
        ? socialRow.display_name.trim()
        : `${channel === 'instagram' ? 'Instagram' : 'Messenger'} ${externalCustomerId.slice(-6)}`;

    const session = {
      id: String(socialRow.id),
      companyId: company.id,
      customerPhone,
      stage: 'social',
      context: {
        ...(socialRow.agent_context?.mw1_attention_tag?{mw1_attention_tag:socialRow.agent_context.mw1_attention_tag}:{}),
        channel,
        externalCustomerId,
        displayName,
        username:
          typeof socialRow.username === 'string'
            ? socialRow.username
            : null,
        profilePictureUrl:
          typeof socialRow.profile_picture_url === 'string'
            ? socialRow.profile_picture_url
            : null,
      },
      lastMessageAt:
        typeof socialRow.last_message_at === 'string'
          ? socialRow.last_message_at
          : new Date().toISOString(),
      lastCustomerMessageAt:
        typeof socialRow.last_customer?.[0]?.created_at === 'string'
          ? socialRow.last_customer[0].created_at : null,
      pendingCount:
        Number(socialRow.pending_count) || 0,
      pendingSince:
        typeof socialRow.pending_since === 'string'
          ? socialRow.pending_since
          : null,
      attentionStatus:
        this.attentionStatus(socialRow.attention_status),
      assignedToUserId:
        typeof socialRow.assigned_to_user_id === 'string'
          ? socialRow.assigned_to_user_id
          : null,
      assignedToName:
        typeof socialRow.assigned_to_name === 'string'
          ? socialRow.assigned_to_name
          : null,
      takenAt:
        typeof socialRow.taken_at === 'string'
          ? socialRow.taken_at
          : null,
      closedAt:
        typeof socialRow.closed_at === 'string'
          ? socialRow.closed_at
          : null,
    };

    const requestedAfter = afterInput.trim();
    const requestedBefore = beforeInput.trim();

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

    let messagesQuery = client
      .from('social_conversations')
      .select(
        'id, session_id, message, sender, author_type, message_type, media_url, provider_message_id, delivery_status, provider_error, created_at',
      )
      .eq('session_id', sessionId)
      .eq('company_id', company.id);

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

    const { data: messageRows, error: messageError } =
      await messagesQuery;

    if (messageError) {
      throw new Error(
        `No se pudo consultar el historial social: ${messageError.message}`,
      );
    }

    const orderedMessageRows =
      validAfter
        ? (messageRows ?? [])
        : [...(messageRows ?? [])].reverse();

    const contact: ContactRecord = {
      id: `social-session:${sessionId}`,
      companyId: company.id,
      phone: customerPhone,
      displayName,
      primaryChannel: channel,
      tags: [],
      notes: '',
      firstSeenAt:
        typeof socialRow.created_at === 'string'
          ? socialRow.created_at
          : null,
      lastActivityAt:
        typeof socialRow.last_message_at === 'string'
          ? socialRow.last_message_at
          : null,
    };

    return {
      company,
      session,
      contact,
      messages:
        orderedMessageRows.map((messageRow) =>
          this.toInboxMessage(messageRow),
        ),
    };
  }

  async takeConversation(
    company: {
      id: string;
      slug: string;
      name: string;
    },
    sessionId: string,
    advisor: {
      userId: string;
      fullName: string;
    },
    expected?: { attentionStatus:string; assignedToUserId:string|null },
  ) {
    const userId = advisor.userId.trim();
    const fullName = advisor.fullName.trim();

    if (!userId || !fullName) {
      throw new Error('Falta el asesor autenticado.');
    }

    const now = new Date().toISOString();

    let claimQuery = this.supabaseService
      .getClient()
      .from('social_conversation_sessions')
      .update({
        attention_status: 'human',
        assigned_to_user_id: userId,
        assigned_to_name: fullName,
        taken_at: now,
        closed_at: null,
        updated_at: now,
      })
      .eq('id', sessionId)
      .eq('company_id', company.id);
    if(expected){
      claimQuery=claimQuery.eq('attention_status',expected.attentionStatus);
      claimQuery=expected.assignedToUserId?claimQuery.eq('assigned_to_user_id',expected.assignedToUserId):claimQuery.is('assigned_to_user_id',null);
      const {data,error}=await claimQuery.select('id').maybeSingle();
      if(error||!data) throw new Error('La conversación cambió de estado o ya fue tomada por otro asesor.');
    } else {
      const {error}=await claimQuery;
      if(error) throw new Error(`No se pudo tomar la conversación social: ${error.message}`);
    }

    // Only the updated session state is needed for the take response;
    // don't re-fetch a full 120-message timeline after assigning an advisor.
    const conversation = await this.getConversation(
      company,
      sessionId,
      '', '', '20',
    );

    if (!conversation) {
      throw new Error(
        'La conversación social no existe para esta empresa.',
      );
    }

    return conversation.session;
  }

  private async assertSocialConversationCanClose(
    sessionId: string,
  ): Promise<void> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('social_conversations')
      .select('author_type')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `No se pudo verificar el último mensaje social antes de finalizar la conversación: ${error.message}`,
      );
    }

    if (data?.author_type === 'customer') {
      throw new Error(
        'No se puede finalizar la conversación porque el cliente está esperando respuesta.',
      );
    }
  }

  async closeConversation(
    company: {
      id: string;
      slug: string;
      name: string;
    },
    sessionId: string,
    options: { allowCustomerLastWord?: boolean } = {},
  ) {
    if (options.allowCustomerLastWord !== true) {
      await this.assertSocialConversationCanClose(sessionId);
    }

    const now = new Date().toISOString();

    const { error } = await this.supabaseService
      .getClient()
      .from('social_conversation_sessions')
      .update({
        attention_status: 'closed',
        assigned_to_user_id: null,
        assigned_to_name: null,
        taken_at: null,
        closed_at: now,
        updated_at: now,
      })
      .eq('id', sessionId)
      .eq('company_id', company.id);

    if (error) {
      throw new Error(
        `No se pudo finalizar la conversación social: ${error.message}`,
      );
    }

    const conversation = await this.getConversation(
      company,
      sessionId,
    );

    if (!conversation) {
      throw new Error(
        'La conversación social no existe para esta empresa.',
      );
    }

    return conversation.session;
  }

  async resumeAiConversation(
    company: {
      id: string;
      slug: string;
      name: string;
    },
    sessionId: string,
  ) {
    const now = new Date().toISOString();

    const { error } = await this.supabaseService
      .getClient()
      .from('social_conversation_sessions')
      .update({
        attention_status: 'ai',
        assigned_to_user_id: null,
        assigned_to_name: null,
        taken_at: null,
        closed_at: null,
        updated_at: now,
      })
      .eq('id', sessionId)
      .eq('company_id', company.id);

    if (error) {
      throw new Error(
        `No se pudo devolver la conversación social a la IA: ${error.message}`,
      );
    }

    const conversation = await this.getConversation(
      company,
      sessionId,
    );

    if (!conversation) {
      throw new Error(
        'La conversación social no existe para esta empresa.',
      );
    }

    return conversation.session;
  }

  private toInboxMessage(row: any): InboxMessage {
    const rawType =
      typeof row.message_type === 'string'
        ? row.message_type
        : 'text';

    const messageType:
      | 'text'
      | 'audio'
      | 'image'
      | 'video'
      | 'document' =
      rawType === 'audio'
        ? 'audio'
        : rawType === 'image'
          ? 'image'
          : rawType === 'video'
            ? 'video'
            : rawType === 'attachment'
              ? 'document'
              : 'text';

    const rawAuthor =
      typeof row.author_type === 'string'
        ? row.author_type
        : '';

    const authorType:
      | 'customer'
      | 'ai'
      | 'advisor' =
      rawAuthor === 'advisor'
        ? 'advisor'
        : rawAuthor === 'assistant' ||
            rawAuthor === 'ai'
          ? 'ai'
          : 'customer';

    return {
      id:
        row.id === null || row.id === undefined
          ? null
          : String(row.id),
      sessionId:
        typeof row.session_id === 'string'
          ? row.session_id
          : '',
      message:
        typeof row.message === 'string'
          ? row.message
          : '',
      sender:
        typeof row.sender === 'string'
          ? row.sender
          : 'customer',
      authorType,
      messageType,
      messageMetadata: null,
      mediaMimeType: null,
      mediaStoragePath:
        typeof row.media_url === 'string'
          ? row.media_url
          : null,
      mediaVoice: false,
      providerMessageId:
        typeof row.provider_message_id === 'string'
          ? row.provider_message_id
          : null,
      deliveryStatus:
        typeof row.delivery_status === 'string'
          ? row.delivery_status
          : row.author_type !== 'customer' && typeof row.provider_message_id === 'string'
            ? 'sent'
            : null,
      providerError:
        typeof row.provider_error === 'string'
          ? row.provider_error
          : null,
      replyToProviderMessageId: null,
      replyToMessage: null,
      messageSource: this.sourceName(row),
      sourceName: this.sourceName(row),
      createdAt:
        typeof row.created_at === 'string'
          ? row.created_at
          : null,
    };
  }

  private sourceName(row: any): string {
    const channel = this.channel(row.channel);

    return channel === 'instagram'
      ? 'Instagram'
      : 'Messenger';
  }

  private channel(value: unknown): SocialChannel {
    return value === 'instagram'
      ? 'instagram'
      : 'messenger';
  }

  private attentionStatus(
    value: unknown,
  ): AttentionStatus {
    if (
      value === 'waiting' ||
      value === 'human' ||
      value === 'closed'
    ) {
      return value;
    }

    return 'ai';
  }
}
