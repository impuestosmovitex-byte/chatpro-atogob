import { canClaimNext, queueIdsFor, readQueueSettings, type QueueRow } from './inbox-queue';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ChatAgentService } from './chat-agent.service';
import {
  ConversationMemoryService,
  type ConversationSession,
  type InboxSessionSummary,
} from './conversation-memory.service';
import { SupabaseService } from './supabase.service';
import { WhatsappMessagingService } from './whatsapp-messaging.service';
import { MetaSocialInboxService } from './meta-social-inbox.service';
import { MetaSocialMessagingService } from './meta-social-messaging.service';
import {
  resolveInboxMediaFilename,
  resolveInboxMediaMimeType,
} from './inbox-media-content.util';

type InboxBody = {
  message?: unknown;
  action?: unknown;
  sessionId?: unknown;
  targetUserId?: unknown;
  replyToProviderMessageId?: unknown;
  templateId?: unknown;
  variables?: unknown;
  closeResult?: unknown;
  closeTag?: unknown;
  closeLastMessageAt?: unknown;
};
const INTERNAL_TEST_PHONE = '000000000000000';
type Actor = {
  userId: string;
  fullName: string;
  permissions: Set<string>;
  isFullAccess: boolean;
};

@Controller('inbox')
export class InboxController {
  constructor(
    private readonly conversationMemoryService: ConversationMemoryService,
    private readonly supabaseService: SupabaseService,
    private readonly whatsappMessagingService: WhatsappMessagingService,
    private readonly chatAgentService: ChatAgentService,
    private readonly metaSocialInboxService: MetaSocialInboxService,
    private readonly metaSocialMessagingService: MetaSocialMessagingService,
  ) {}

  @Get()
  async list(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Query('status') status = 'all',
    @Query('limit') limit = '20',
    @Query('offset') offset = '0',
    @Query('includeAutomations') includeAutomations = 'true',
    @Query('search') search = '',
    @Query('advisor') advisor = '',
    @Query('order') order = 'company',
  ) {
    this.authorize(key);

    const companySlug = this.requiredCompany(company);
    const profile =
      await this.conversationMemoryService.getCompanyProfile(companySlug);

    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      profile.id,
    );

    const queueSettings = readQueueSettings(profile.settings?.inbox_queue);
    const candidateSettings = order==='recent'?{...queueSettings,mode:'recent' as const,prioritizeExpiry:false}:order==='oldest'?{...queueSettings,mode:'fifo' as const,prioritizeExpiry:false}:order==='expiry'?{...queueSettings,mode:'fifo' as const,prioritizeExpiry:true}:queueSettings;
    const [queueRows,settings,workloadResult]=await Promise.all([
      this.loadQueueRows(profile.id,candidateSettings),
      this.getAiTakeSettings(profile.id),
      actor.userId?this.supabaseService.getClient().rpc('mw1_workload',{p_company:profile.id,p_user:actor.userId,p_limit:queueSettings.activeLimit,p_idle:queueSettings.idleMinutes}):Promise.resolve({data:[],error:null})
    ]);
    const workload=(workloadResult.data??[]) as Array<{session_id:string;channel:string;work_state:string;last_customer_at:string|null;reply_at:string|null;attention_tag:string|null}>;
    const workloadMap=new Map(workload.map(r=>[r.session_id,r]));
    const queueById = new Map(queueRows.map((row,index)=>[row.session_id,{row,rank:index}]));
    const waQueueIds = queueIdsFor(queueRows,'whatsapp',status,advisor,Number(offset),Number(limit));
    if((status==='all'||status==='human')&&(!advisor||advisor===actor.userId)) waQueueIds.push(...workload.filter(r=>r.channel==='whatsapp').slice(0,100).map(r=>r.session_id));
    const socialQueueIds = queueIdsFor(queueRows,'social',status,advisor,Number(offset),Number(limit));

    if((status==='all'||status==='human')&&(!advisor||advisor===actor.userId)) socialQueueIds.push(...workload.filter(r=>r.channel!=='whatsapp').slice(0,100).map(r=>r.session_id));

    // Permissions are verified first. These four read-only queries are
    // independent: running them concurrently avoids serial round trips
    // each time a company refreshes the unified inbox.
    const has = (key:string)=>actor.isFullAccess||actor.permissions.has(key);
    const visibility = {
      isFullAccess:actor.isFullAccess,userId:actor.userId,
      canViewOwn:has('inbox.view_own'),canViewAi:has('inbox.view_ai'),canViewWaiting:has('inbox.view_waiting'),canViewTeam:has('inbox.view_team'),
      canTakeAi:has('inbox.take_ai'),canTakeWaiting:has('inbox.take_waiting'),canTakeAll:has('inbox.take_all'),canTakeLegacy:has('inbox.take'),
      ...settings,
    };
    const [payload, socialSessions, automationSessions] =
      await Promise.all([
        this.conversationMemoryService.listInboxSessions(
          companySlug,
          {
            status,
            limit: Number(limit),
            offset: Number(offset),
            search,
            advisorUserId: advisor,
            queueIds: waQueueIds,
            visibility,
            order,
          },
        ),
        this.metaSocialInboxService.listSessions(profile.id, {
          status,
          limit: Number(limit),
          search,
          advisorUserId: advisor,
          queueIds: socialQueueIds,
          visibility,
          order,
          offset:Number(offset),
        }),
        includeAutomations === 'false' || !has('inbox.view_ai')
          ? Promise.resolve([])
          : this.conversationMemoryService.listAutomaticOnlyInboxSessions(
              companySlug,
              { status, offset: Number(offset), search },
            ),
      ]);

    const mergedSessions = [
      ...payload.sessions,
      ...socialSessions,
      ...automationSessions,
    ].sort(
      (left, right) =>
        new Date(right.lastMessageAt).getTime() -
        new Date(left.lastMessageAt).getTime(),
    );

    const sessions = mergedSessions
      .filter((session) => !this.isInternalTestSession(session))
      .map((session) => {
        const takeAvailability =
          this.takeAvailability(actor, session, settings);
        const canView = this.canView(actor, session);
        const restricted = !canView;

        return {
          ...session,
          ...(restricted ? { customerPhone: '', context: { channel: session.context?.channel }, pendingCount: 0, pendingSince: null } : {}),
          queueWaitSince: restricted ? null : queueById.get(session.id)?.row.wait_since ?? null,
          queueUrgent: !restricted && queueById.get(session.id)?.row.urgent === true,
          queueRank: restricted ? null : queueById.get(session.id)?.rank ?? null,
          workState: restricted?null:workloadMap.get(session.id)?.work_state??null,
          ...takeAvailability,
          takeAvailable: session.context?.read_only_automation === true ? false : takeAvailability.takeAvailable,
          restricted,
          contact: restricted
            ? null
            : (
                session as InboxSessionSummary & {
                  contact?: unknown;
                }
              ).contact,
          lastMessage: restricted ? null : session.lastMessage,
          lastCustomerMessageAt: restricted ? null : session.lastCustomerMessageAt,
        };
      })
      .filter(
        (session) =>
          !session.restricted || session.takeAvailable === true,
      );

    return {
      ok: true,
      ...payload,
      viewScope: this.inboxViewScope(actor, settings),
      pendingTotal: has('inbox.view_team') && has('inbox.view_ai') && has('inbox.view_waiting')
        ? payload.pendingTotal + socialSessions.reduce((total, session)=>total+Math.max(0,session.pendingCount),0)
        : sessions.reduce((total,session)=>total+Math.max(0,session.pendingCount),0),
      sessions: sessions.sort((a,b)=>{
        const ar=a.queueRank,br=b.queueRank;
        if(ar!==null||br!==null) return (ar??Number.MAX_SAFE_INTEGER)-(br??Number.MAX_SAFE_INTEGER);
        return Date.parse(b.lastMessageAt)-Date.parse(a.lastMessageAt);
      }),
      workload:workloadResult.error?null:workload,
      personalReplies: workload.filter(r=>r.work_state!=='waiting_customer'&&r.reply_at).map(r=>({id:r.session_id,at:r.reply_at})),
      queueSettings,
      canTakeNext: canClaimNext(actor,queueSettings),
    };
  }

  private async loadQueueRows(companyId:string, config:ReturnType<typeof readQueueSettings>):Promise<QueueRow[]> {
    try {
      const {data,error}=await this.supabaseService.getClient().rpc('mw1_inbox_queue_candidates',{p_company:companyId,p_mode:config.mode,p_expiry:config.prioritizeExpiry});
      if(error) throw new Error(error.message);
      return (data??[]) as QueueRow[];
    } catch(error) {
      // During a rolling deployment the normal inbox remains usable.
      console.warn('[MW1][queue] No se pudo recuperar prioridad',error);
      return [];
    }
  }

  @Post('take-next')
  @HttpCode(200)
  async takeNextConversation(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
  ) {
    this.authorize(key);
    const profile=await this.conversationMemoryService.getCompanyProfile(this.requiredCompany(company));
    const actor=await this.actor(sessionType,userId,fullName,headerCompanyId,roleKey,profile.id);
    const config=readQueueSettings(profile.settings?.inbox_queue);
    if(!canClaimNext(actor,config)) throw new ForbiddenException('No tienes permiso para tomar la siguiente conversación.');
    const advisor=actor.userId?{userId:actor.userId,fullName:actor.fullName}:await this.resolveBootstrapOwner(profile.id);
    const {data,error}=await this.supabaseService.getClient().rpc('mw1_claim_next_conversation',{
      p_company:profile.id,p_user:advisor.userId,p_name:advisor.fullName,p_mode:config.mode,p_expiry:config.prioritizeExpiry
    });
    if(error) throw new BadRequestException('No se pudo tomar la siguiente conversación: '+error.message);
    const row=data?.[0];
    if(!row?.session_id) return {ok:true,sessionId:null};
    await this.conversationMemoryService.recordQueueAssignment(profile.id,row.session_id,row.channel,advisor);
    return {ok:true,sessionId:row.session_id,channel:row.channel};
  }

  @Post(':sessionId/attention-tag')
  @HttpCode(200)
  async saveAttentionTag(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
    @Body() body: InboxBody = {},
  ){
    this.authorize(key);
    const profile=await this.conversationMemoryService.getCompanyProfile(this.requiredCompany(company));
    const actor=await this.actor(sessionType,userId,fullName,headerCompanyId,roleKey,profile.id);
    const tag=typeof body.message==='string'?body.message.trim():'';
    if(!tag||tag.length>60) throw new BadRequestException('Selecciona una etiqueta válida de la empresa.');
    const {data:definition,error:definitionError}=await this.supabaseService.getClient()
      .from('contact_tag_definitions').select('name').eq('company_id',profile.id).eq('name',tag).eq('is_active',true).maybeSingle();
    if(definitionError) throw new BadRequestException('No se pudieron verificar las etiquetas de la empresa.');
    if(!definition) throw new BadRequestException('Esta etiqueta ya no está activa en tu empresa. Actualiza la lista y selecciona otra.');
    const social=await this.metaSocialInboxService.getConversation({id:profile.id,slug:profile.slug,name:profile.name},sessionId,'','','20');
    const conversation=social??await this.conversationMemoryService.getInboxConversation(profile.slug,sessionId,'','','20');
    this.assertManageOwn(actor,conversation.session,'inbox.reply');
    const advisor=actor.userId?actor:await this.resolveBootstrapOwner(profile.id);
    const channel=social?String(conversation.session.context.channel):'whatsapp';
    const {data,error}=await this.supabaseService.getClient().rpc('mw1_save_attention_tag',{p_company:profile.id,p_user:advisor.userId,p_session:sessionId,p_channel:channel,p_tag:tag,p_supervisor:actor.isFullAccess});
    if(error||data!==true) throw new BadRequestException('No se pudo guardar la etiqueta; verifica que la conversación esté asignada.');
    return {ok:true,tag};
  }

  @Get('transfer-targets')
  async transferTargets(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
  ) {
    this.authorize(key);
    const profile = await this.conversationMemoryService.getCompanyProfile(
      this.requiredCompany(company),
    );
    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      profile.id,
    );

    return {
      ok: true,
      targets: await this.listTransferTargets(profile.id, actor.userId),
    };
  }

  @Get(':sessionId')
  async getConversation(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Query('after') after = '',
    @Query('before') before = '',
    @Query('messageLimit') messageLimit = '',
    @Param('sessionId') sessionId = '',
  ) {
    this.authorize(key);

    const companySlug = this.requiredCompany(company);

    const profile =
      await this.conversationMemoryService.getCompanyProfile(
        companySlug,
      );

    // A display-only activity thread must never be mistaken for a real
    // conversation session. Resolve it without creating a DB session.
    const automationConversation =
      sessionId.startsWith('automation:')
        ? await this.conversationMemoryService.getAutomaticOnlyInboxConversation(
            companySlug, sessionId, after, before, messageLimit,
          )
        : null;
    const socialConversation = automationConversation
      ? null
      : await this.metaSocialInboxService.getConversation(
          {
            id: profile.id,
            slug: profile.slug,
            name: profile.name,
          },
          sessionId,
          after,
          before,
          messageLimit,
        );

    const conversation =
      automationConversation ??
      socialConversation ??
      (await this.conversationMemoryService.getInboxConversation(
        companySlug,
        sessionId,
        after,
        before,
        messageLimit,
      ));
    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    const readonlyAutomation =
      conversation.session.context?.read_only_automation === true;

    if (readonlyAutomation) {
      this.assertView(actor, conversation.session);
      // actor() has checked the active user, company and inbox.view;
      // never show take/send/transfer actions on a synthetic thread.
      return {
        ok: true,
        ...conversation,
        session: {
          ...conversation.session,
          takeAvailable: false,
          takeBlockedReason:
            'Historial de notificaciones de solo lectura. Cuando el cliente responda, tendrá un chat normal.',
        },
        historyRestricted: false,
        readOnlyAutomation: true,
      };
    }

    if (conversation.session.attentionStatus === 'closed') {
      throw new BadRequestException(
        'La conversación está finalizada. Si el cliente vuelve a escribir, la IA la reabrirá automáticamente.',
      );
    }

    const settings = await this.getAiTakeSettings(conversation.company.id);
    const availability = this.takeAvailability(
      actor,
      conversation.session,
      settings,
    );
    const session = {
      ...conversation.session,
      ...availability,
    };

    if (this.canView(actor, conversation.session)) {
      return {
        ok: true,
        ...conversation,
        session,
        historyRestricted: false,
      };
    }

    if (availability.takeAvailable) {
      return {
        ok: true,
        company: conversation.company,
        session: { ...session, customerPhone: '', context: { channel: session.context?.channel }, pendingCount: 0, pendingSince: null, lastCustomerMessageAt: null },
        contact: null,
        messages: [],
        historyRestricted: true,
      };
    }

    throw new ForbiddenException(
      availability.takeBlockedReason ||
        'No tienes permiso para ver esta conversación.',
    );
  }

  @Post('internal-test')
  @HttpCode(200)
  async internalTest(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Body() body: InboxBody = {},
  ) {
    this.authorize(key);

    const profile = await this.conversationMemoryService.getCompanyProfile(
      this.requiredCompany(company),
    );
    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      profile.id,
    );

    if (!actor.isFullAccess) {
      throw new ForbiddenException(
        'Solo un propietario o administrador puede probar el agente.',
      );
    }

    const action = this.readText(body.action);

    if (action === 'start') {
      const created =
        await this.conversationMemoryService.getOrCreateSessionByCompanyId(
          profile.id,
          INTERNAL_TEST_PHONE,
        );

      const client = this.supabaseService.getClient();
      const { error: messagesError } = await client
        .from('conversations')
        .delete()
        .eq('session_id', created.id);

      if (messagesError) {
        throw new BadRequestException(
          `No se pudo reiniciar la prueba: ${messagesError.message}`,
        );
      }

      const { error: contactError } = await client
        .from('contacts')
        .delete()
        .eq('company_id', profile.id)
        .eq('phone', INTERNAL_TEST_PHONE);

      if (contactError) {
        throw new BadRequestException(
          `No se pudo preparar la prueba: ${contactError.message}`,
        );
      }

      await this.conversationMemoryService.resumeAiConversation(created.id);

      const session = await this.conversationMemoryService.updateSession(
        created.id,
        {
          stage: 'active',
          context: {
            internal_test: true,
            internal_test_started_at: new Date().toISOString(),
          },
        },
      );

      return {
        ok: true,
        internal_test: true,
        conversation: await this.conversationMemoryService.getInboxConversation(
          profile.slug,
          session.id,
        ),
      };
    }

    if (action !== 'message') {
      throw new BadRequestException('Acción de prueba no válida.');
    }

    const sessionId = this.readText(body.sessionId);
    const message = this.readText(body.message);

    if (!sessionId || !message) {
      throw new BadRequestException(
        'Escribe un mensaje para probar el agente.',
      );
    }

    const current = await this.conversationMemoryService.getInboxConversation(
      profile.slug,
      sessionId,
    );

    if (!this.isInternalTestSession(current.session)) {
      throw new ForbiddenException(
        'Esta no es una conversación interna de prueba.',
      );
    }

    let session = current.session;

    if (session.attentionStatus !== 'ai') {
      session = await this.conversationMemoryService.resumeAiConversation(
        session.id,
      );
    }

    await this.conversationMemoryService.saveMessage({
      companyId: profile.id,
      sessionId: session.id,
      customerPhone: INTERNAL_TEST_PHONE,
      message,
      sender: 'customer',
      authorType: 'customer',
    });

    session = await this.conversationMemoryService.updateSession(session.id, {
      context: session.context,
    });

    const reply = await this.chatAgentService.reply(profile, session, message);

    const afterAgent = await this.conversationMemoryService.getSessionById(
      session.id,
    );

    await this.conversationMemoryService.saveMessage({
      companyId: profile.id,
      sessionId: afterAgent.id,
      customerPhone: INTERNAL_TEST_PHONE,
      message: reply,
      sender: 'assistant',
      authorType: 'ai',
      aiResponse: reply,
    });

    await this.conversationMemoryService.updateSession(afterAgent.id, {
      context: afterAgent.context,
    });

    return {
      ok: true,
      internal_test: true,
      conversation: await this.conversationMemoryService.getInboxConversation(
        profile.slug,
        afterAgent.id,
      ),
    };
  }

  @Post(':sessionId/take')
  @HttpCode(200)
  async takeConversation(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
  ) {
    this.authorize(key);

    const companySlug = this.requiredCompany(company);

    const profile =
      await this.conversationMemoryService.getCompanyProfile(
        companySlug,
      );

    const companyInfo = {
      id: profile.id,
      slug: profile.slug,
      name: profile.name,
    };

    const socialConversation =
      await this.metaSocialInboxService.getConversation(
        companyInfo,
        sessionId,
        '', '', '20',
      );

    const conversation =
      socialConversation ??
      (await this.conversationMemoryService.getInboxConversation(
        companySlug,
        sessionId,
        '', '', '20',
      ));

    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    const settings =
      await this.getAiTakeSettings(
        conversation.company.id,
      );

    const availability = this.takeAvailability(
      actor,
      conversation.session,
      settings,
    );

    if (!availability.takeAvailable) {
      throw new ForbiddenException(
        availability.takeBlockedReason ||
          'No puedes tomar esta conversación.',
      );
    }

    const advisor = actor.userId
      ? {
          userId: actor.userId,
          fullName: actor.fullName,
        }
      : await this.resolveBootstrapOwner(
          conversation.company.id,
        );

    const channel=socialConversation?String(conversation.session.context.channel):'whatsapp';
    const {data,error}=await this.supabaseService.getClient().rpc('mw1_claim_manual',{p_company:profile.id,p_user:advisor.userId,p_name:advisor.fullName,p_session:sessionId,p_channel:channel,p_expected:conversation.session.attentionStatus,p_owner:conversation.session.assignedToUserId});
    if(error) throw new BadRequestException('No se pudo tomar la conversación. Actualiza la bandeja e inténtalo de nuevo.');
    if(data==='forbidden') throw new ForbiddenException('No tienes permiso para tomar esta conversación.');
    if(data==='full') throw new BadRequestException('Ya utilizaste tus cupos de atención y los 3 cupos manuales adicionales. Finaliza o deja en espera un chat antes de tomar otro.');
    if(data!=='normal'&&data!=='reserve') throw new BadRequestException('La conversación cambió de estado. Actualiza la bandeja e inténtalo de nuevo.');
    await this.conversationMemoryService.recordQueueAssignment(profile.id,sessionId,channel,advisor);
    return {ok:true,session:socialConversation?(await this.metaSocialInboxService.getConversation(companyInfo,sessionId,'','','20'))?.session:await this.conversationMemoryService.getSessionById(sessionId)};
  }

  @Post(':sessionId/transfer')
  @HttpCode(200)
  async transferConversation(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
    @Body() body: InboxBody = {},
  ) {
    this.authorize(key);

    const socialTransferCompanySlug =
      this.requiredCompany(company);

    const socialTransferProfile =
      await this.conversationMemoryService.getCompanyProfile(
        socialTransferCompanySlug,
      );

    const socialTransferCompany = {
      id: socialTransferProfile.id,
      slug: socialTransferProfile.slug,
      name: socialTransferProfile.name,
    };

    const socialTransferConversation =
      await this.metaSocialInboxService.getConversation(
        socialTransferCompany,
        sessionId,
      );

    if (socialTransferConversation) {
      const socialTransferActor =
        await this.actor(
          sessionType,
          userId,
          fullName,
          headerCompanyId,
          roleKey,
          socialTransferProfile.id,
        );

      if (
        socialTransferConversation.session.attentionStatus !==
        'human'
      ) {
        throw new BadRequestException(
          'Solo se puede transferir una conversación tomada por un asesor.',
        );
      }

      if (!socialTransferActor.isFullAccess) {
        if (
          !socialTransferActor.permissions.has('inbox.reply')
        ) {
          throw new ForbiddenException(
            'No tienes permiso para transferir conversaciones.',
          );
        }

        if (
          socialTransferConversation.session.assignedToUserId !==
          socialTransferActor.userId
        ) {
          throw new ForbiddenException(
            'Solo puedes transferir conversaciones asignadas a tu usuario.',
          );
        }
      }

      const socialTargetUserId =
        this.readText(body.targetUserId);

      if (!socialTargetUserId) {
        throw new BadRequestException(
          'Selecciona el nuevo asesor.',
        );
      }

      if (
        socialTargetUserId ===
        socialTransferConversation.session.assignedToUserId
      ) {
        throw new BadRequestException(
          'La conversación ya está asignada a este asesor.',
        );
      }

      const socialTarget =
        await this.resolveTransferTarget(
          socialTransferProfile.id,
          socialTargetUserId,
        );

      const socialSession =
        await this.metaSocialInboxService.takeConversation(
          socialTransferCompany,
          sessionId,
          {
            userId: socialTarget.userId,
            fullName: socialTarget.fullName,
          },
        );

      return {
        ok: true,
        session: socialSession,
        transferredTo: socialTarget,
      };
    }

    const conversation =
      await this.conversationMemoryService.getInboxConversation(
        this.requiredCompany(company),
        sessionId,
      );
    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    if (conversation.session.attentionStatus !== 'human') {
      throw new BadRequestException(
        'Solo se puede transferir una conversación tomada por un asesor.',
      );
    }

    if (!actor.isFullAccess) {
      if (!actor.permissions.has('inbox.reply')) {
        throw new ForbiddenException(
          'No tienes permiso para transferir conversaciones.',
        );
      }

      if (conversation.session.assignedToUserId !== actor.userId) {
        throw new ForbiddenException(
          'Solo puedes transferir conversaciones asignadas a tu usuario.',
        );
      }
    }

    const targetUserId = this.readText(body.targetUserId);

    if (!targetUserId) {
      throw new BadRequestException('Selecciona el nuevo asesor.');
    }

    if (targetUserId === conversation.session.assignedToUserId) {
      throw new BadRequestException(
        'La conversación ya está asignada a este asesor.',
      );
    }

    const target = await this.resolveTransferTarget(
      conversation.company.id,
      targetUserId,
    );
    const session = await this.conversationMemoryService.takeConversation(
      sessionId,
      {
        userId: target.userId,
        fullName: target.fullName,
      },
    );

    return {
      ok: true,
      session,
      transferredTo: target,
    };
  }

  @Post(':sessionId/close')
  @HttpCode(200)
  async closeConversation(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
    @Body() body: InboxBody = {},
  ) {
    this.authorize(key);

    const companySlug = this.requiredCompany(company);

    const profile =
      await this.conversationMemoryService.getCompanyProfile(
        companySlug,
      );

    const companyInfo = {
      id: profile.id,
      slug: profile.slug,
      name: profile.name,
    };

    const socialConversation =
      await this.metaSocialInboxService.getConversation(
        companyInfo,
        sessionId,
      );

    const conversation =
      socialConversation ??
      (await this.conversationMemoryService.getInboxConversation(
        companySlug,
        sessionId,
      ));

    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    this.assertManageOwn(
      actor,
      conversation.session,
      'inbox.close',
    );

    if(conversation.session.attentionStatus!=='human') throw new BadRequestException('La conversación ya no está asignada a un asesor.');
    const result=this.readText(body.closeResult);
    if(!['resolved','not_resolved','no_response','not_interested'].includes(result))throw new BadRequestException('Selecciona el resultado de la atención antes de finalizar.');
    const last=this.readText(body.closeLastMessageAt);
    if(!last || Date.parse(last)!==Date.parse(conversation.session.lastMessageAt))throw new BadRequestException('Llegó un mensaje nuevo. Revísalo antes de finalizar.');
    const tag=this.readText(body.closeTag);
    const advisor=actor.userId?actor:await this.resolveBootstrapOwner(profile.id);
    const channel=socialConversation?String(conversation.session.context.channel):'whatsapp';
    const client=this.supabaseService.getClient();
    const {data:finished,error:finishError}=await client.rpc('mw1_finish_advisor_chat',{
      p_company:profile.id,p_user:advisor.userId,p_name:advisor.fullName,p_session:sessionId,p_channel:channel,
      p_owner:conversation.session.assignedToUserId,p_taken:conversation.session.takenAt,p_last:conversation.session.lastMessageAt,p_result:result,p_tag:tag,
    });
    if(finishError||finished!==true)throw new BadRequestException('No se pudo finalizar. Verifica la etiqueta y que la conversación no haya cambiado.');
    // A failed refill must not turn a committed disposition into a failed close.
    let nextSessionId:string|null=null;
    try {
      await this.conversationMemoryService.assignWaitingSessionsToAdvisor(profile.id,advisor);
      const cfg=readQueueSettings(profile.settings?.inbox_queue);
      const {data:work,error:workError}=await client.rpc('mw1_workload',{p_company:profile.id,p_user:advisor.userId,p_limit:cfg.activeLimit,p_idle:cfg.idleMinutes});
      if(!workError&&Array.isArray(work)){
        const now=Date.now();
        const urgent=(r:any)=>r.channel==='whatsapp'&&Date.parse(r.last_customer_at)>now-86400000&&Date.parse(r.last_customer_at)<=now-75600000;
        const active=work.filter((r:any)=>r.work_state==='active'&&r.session_id!==sessionId);
        active.sort((x:any,y:any)=>(cfg.prioritizeExpiry?Number(urgent(y))-Number(urgent(x)):0)||Date.parse(x.wait_since||x.last_customer_at||'')-Date.parse(y.wait_since||y.last_customer_at||''));
        nextSessionId=active[0]?.session_id??null;
      }
    }catch(e){console.warn('[MW1][queue] Cierre guardado; reposición pendiente',e);}
    return {ok:true,disposition:result,status:result==='not_resolved'?'waiting':'closed',nextSessionId};
  }

  @Post(':sessionId/resume-ai')
  @HttpCode(200)
  async resumeAiConversation(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
  ) {
    this.authorize(key);

    const companySlug = this.requiredCompany(company);

    const profile =
      await this.conversationMemoryService.getCompanyProfile(
        companySlug,
      );

    const companyInfo = {
      id: profile.id,
      slug: profile.slug,
      name: profile.name,
    };

    const socialConversation =
      await this.metaSocialInboxService.getConversation(
        companyInfo,
        sessionId,
      );

    const conversation =
      socialConversation ??
      (await this.conversationMemoryService.getInboxConversation(
        companySlug,
        sessionId,
      ));

    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    this.assertManageOwn(
      actor,
      conversation.session,
      'inbox.return_to_ai',
    );

    if (socialConversation) {
      return {
        ok: true,
        session:
          await this.metaSocialInboxService.resumeAiConversation(
            companyInfo,
            sessionId,
          ),
      };
    }

    return {
      ok: true,
      session:
        await this.conversationMemoryService.resumeAiConversation(
          sessionId,
        ),
    };
  }

  @Post(':sessionId/audio')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('audio', {
      limits: { fileSize: 12 * 1024 * 1024 },
    }),
  )
  async sendAdvisorAudio(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
    @UploadedFile()
    file?: {
      buffer: Buffer;
      mimetype: string;
      originalname: string;
      size: number;
    },
  ) {
    this.authorize(key);

    const socialAudioCompanySlug =
      this.requiredCompany(company);

    const socialAudioProfile =
      await this.conversationMemoryService.getCompanyProfile(
        socialAudioCompanySlug,
      );

    const socialAudioCompany = {
      id: socialAudioProfile.id,
      slug: socialAudioProfile.slug,
      name: socialAudioProfile.name,
    };

    const socialAudioConversation =
      await this.metaSocialInboxService.getConversation(
        socialAudioCompany,
        sessionId,
      );

    if (socialAudioConversation) {
      const socialAudioActor =
        await this.actor(
          sessionType,
          userId,
          fullName,
          headerCompanyId,
          roleKey,
          socialAudioProfile.id,
        );

      this.assertManageOwn(
        socialAudioActor,
        socialAudioConversation.session,
        'inbox.reply',
      );

      if (
        !socialAudioActor.isFullAccess &&
        !socialAudioActor.permissions.has('inbox.audio')
      ) {
        throw new ForbiddenException(
          'No tienes permiso para enviar audios.',
        );
      }

      if (
        socialAudioConversation.session.attentionStatus !==
        'human'
      ) {
        throw new BadRequestException(
          'La conversación debe estar tomada por un asesor para enviar audios.',
        );
      }

      if (!file?.buffer?.length) {
        throw new BadRequestException(
          'Graba o selecciona un audio antes de enviarlo.',
        );
      }

      try {
        await this.metaSocialMessagingService.sendAdvisorMedia({
          companyId: socialAudioProfile.id,
          sessionId,
          buffer: file.buffer,
          mimeType: file.mimetype || 'audio/webm',
          filename: file.originalname || 'audio.webm',
          mediaType: 'audio',
          advisorName: socialAudioActor.fullName,
        });
      } catch (error) {
        const detail =
          error instanceof Error
            ? error.message
            : 'Meta rechazó el audio.';

        throw new BadRequestException(
          detail.slice(0, 900),
        );
      }

      return {
        ok: true,
        conversation:
          await this.metaSocialInboxService.getConversation(
            socialAudioCompany,
            sessionId,
          ),
      };
    }

    const conversation =
      await this.conversationMemoryService.getInboxConversation(
        this.requiredCompany(company),
        sessionId,
      );
    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    this.assertManageOwn(actor, conversation.session, 'inbox.reply');

    if (!actor.isFullAccess && !actor.permissions.has('inbox.audio')) {
      throw new ForbiddenException('No tienes permiso para enviar audios.');
    }

    if (conversation.session.attentionStatus !== 'human') {
      throw new BadRequestException(
        'La conversación debe estar tomada por un asesor para enviar audios.',
      );
    }

    if (!file?.buffer?.length) {
      throw new BadRequestException(
        'Graba o selecciona un audio antes de enviarlo.',
      );
    }

    let sent;

    try {
      sent = await this.whatsappMessagingService.sendAudio(
        conversation.company.id,
        conversation.session.customerPhone,
        {
          buffer: file.buffer,
          mimeType: file.mimetype || 'audio/webm',
          filename: file.originalname || 'audio.webm',
        },
      );
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : 'Meta rechazó el audio.';

      console.error('No se pudo enviar el audio del asesor:', error);

      throw new BadRequestException(detail.slice(0, 900));
    }

    await this.conversationMemoryService.saveMessage({
      companyId: conversation.company.id,
      sessionId: conversation.session.id,
      customerPhone: conversation.session.customerPhone,
      message: 'Audio enviado',
      sender: 'assistant',
      authorType: 'advisor',
      aiResponse: null,
      providerMessageId: sent.messageId,
      messageType: 'audio',
      mediaId: sent.mediaId,
      mediaMimeType: sent.mimeType,
      mediaFilename: sent.preparedFilename,
      mediaVoice: sent.mimeType.startsWith('audio/ogg'),
    });
    // Keep an independent, durable copy of the exact audio accepted by Meta.
    try {
      await this.conversationMemoryService.persistIncomingMedia({
        companyId: conversation.company.id,
        sessionId: conversation.session.id,
        mediaId: sent.mediaId,
        providerMessageId: sent.messageId,
        buffer: sent.preparedBuffer,
        mimeType: sent.mimeType,
        filename: sent.preparedFilename,
      });
    } catch (storageError) {
      console.error('[ChatPro][outbound-audio] Meta aceptó el audio pero no se pudo conservar la copia:', storageError);
    }
    await this.conversationMemoryService.touchSession(conversation.session.id);

    return {
      ok: true,
      conversation: await this.conversationMemoryService.getInboxConversation(
        conversation.company.slug,
        conversation.session.id,
      ),
    };
  }

  @Post(':sessionId/image')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('image', {
      limits: { fileSize: 25 * 1024 * 1024 },
    }),
  )
  async sendAdvisorImage(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
    @Body('caption') caption = '',
    @UploadedFile()
    file?: {
      buffer: Buffer;
      mimetype: string;
      originalname: string;
      size: number;
    },
  ) {
    this.authorize(key);

    const socialImageCompanySlug =
      this.requiredCompany(company);

    const socialImageProfile =
      await this.conversationMemoryService.getCompanyProfile(
        socialImageCompanySlug,
      );

    const socialImageCompany = {
      id: socialImageProfile.id,
      slug: socialImageProfile.slug,
      name: socialImageProfile.name,
    };

    const socialImageConversation =
      await this.metaSocialInboxService.getConversation(
        socialImageCompany,
        sessionId,
      );

    if (socialImageConversation) {
      const socialImageActor =
        await this.actor(
          sessionType,
          userId,
          fullName,
          headerCompanyId,
          roleKey,
          socialImageProfile.id,
        );

      this.assertManageOwn(
        socialImageActor,
        socialImageConversation.session,
        'inbox.reply',
      );

      if (
        !socialImageActor.isFullAccess &&
        !socialImageActor.permissions.has('inbox.media.send')
      ) {
        throw new ForbiddenException(
          'No tienes permiso para enviar imágenes o archivos.',
        );
      }

      if (
        socialImageConversation.session.attentionStatus !==
        'human'
      ) {
        throw new BadRequestException(
          'La conversación debe estar tomada por un asesor para enviar imágenes.',
        );
      }

      if (!file?.buffer?.length) {
        throw new BadRequestException(
          'Selecciona una imagen antes de enviarla.',
        );
      }

      try {
        await this.metaSocialMessagingService.sendAdvisorMedia({
          companyId: socialImageProfile.id,
          sessionId,
          buffer: file.buffer,
          mimeType: file.mimetype || 'image/jpeg',
          filename: file.originalname || 'imagen.jpg',
          mediaType: 'image',
          caption,
          advisorName: socialImageActor.fullName,
        });
      } catch (error) {
        const detail =
          error instanceof Error
            ? error.message
            : 'Meta rechazó la imagen.';

        throw new BadRequestException(
          detail.slice(0, 900),
        );
      }

      return {
        ok: true,
        conversation:
          await this.metaSocialInboxService.getConversation(
            socialImageCompany,
            sessionId,
          ),
      };
    }

    const conversation =
      await this.conversationMemoryService.getInboxConversation(
        this.requiredCompany(company),
        sessionId,
      );
    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    this.assertManageOwn(actor, conversation.session, 'inbox.reply');

    if (
      !actor.isFullAccess &&
      !actor.permissions.has('inbox.media.send')
    ) {
      throw new ForbiddenException(
        'No tienes permiso para enviar imágenes o archivos.',
      );
    }

    if (conversation.session.attentionStatus !== 'human') {
      throw new BadRequestException(
        'La conversación debe estar tomada por un asesor para enviar imágenes.',
      );
    }

    if (!file?.buffer?.length) {
      throw new BadRequestException('Selecciona una imagen antes de enviarla.');
    }

    let sent;

    try {
      sent = await this.whatsappMessagingService.sendImage(
        conversation.company.id,
        conversation.session.customerPhone,
        {
          buffer: file.buffer,
          mimeType: file.mimetype || 'image/jpeg',
          filename: file.originalname || 'imagen.jpg',
          caption,
        },
      );
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : 'Meta rechazó la imagen.';

      console.error('No se pudo enviar la imagen del asesor:', error);
      throw new BadRequestException(detail.slice(0, 900));
    }

    const cleanCaption = caption.trim().slice(0, 1024);
    const messageText = cleanCaption
      ? `📷 Imagen enviada: ${cleanCaption}`
      : '📷 Imagen enviada.';

    await this.conversationMemoryService.saveMessage({
      companyId: conversation.company.id,
      sessionId: conversation.session.id,
      customerPhone: conversation.session.customerPhone,
      message: messageText,
      sender: 'assistant',
      authorType: 'advisor',
      aiResponse: null,
      providerMessageId: sent.messageId,
      messageType: 'image',
      mediaId: sent.mediaId,
      mediaMimeType: sent.mimeType,
      mediaFilename: sent.normalizedFilename || 'imagen-whatsapp.jpg',
      mediaVoice: false,
    });

    await this.conversationMemoryService.persistIncomingMedia({
      companyId: conversation.company.id,
      sessionId: conversation.session.id,
      mediaId: sent.mediaId,
      providerMessageId: sent.messageId,
      buffer: sent.normalizedBuffer || file.buffer,
      mimeType: sent.mimeType,
      filename: sent.normalizedFilename || 'imagen-whatsapp.jpg',
    });

    await this.conversationMemoryService.touchSession(conversation.session.id);

    return {
      ok: true,
      conversation: await this.conversationMemoryService.getInboxConversation(
        conversation.company.slug,
        conversation.session.id,
      ),
    };
  }

  @Post(':sessionId/file')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 100 * 1024 * 1024 },
    }),
  )
  async sendAdvisorFile(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
    @Body('caption') caption = '',
    @UploadedFile()
    file?: {
      buffer: Buffer;
      mimetype: string;
      originalname: string;
      size: number;
    },
  ) {
    this.authorize(key);

    const socialFileCompanySlug =
      this.requiredCompany(company);

    const socialFileProfile =
      await this.conversationMemoryService.getCompanyProfile(
        socialFileCompanySlug,
      );

    const socialFileCompany = {
      id: socialFileProfile.id,
      slug: socialFileProfile.slug,
      name: socialFileProfile.name,
    };

    const socialFileConversation =
      await this.metaSocialInboxService.getConversation(
        socialFileCompany,
        sessionId,
      );

    if (socialFileConversation) {
      const socialFileActor =
        await this.actor(
          sessionType,
          userId,
          fullName,
          headerCompanyId,
          roleKey,
          socialFileProfile.id,
        );

      this.assertManageOwn(
        socialFileActor,
        socialFileConversation.session,
        'inbox.reply',
      );

      if (
        !socialFileActor.isFullAccess &&
        !socialFileActor.permissions.has('inbox.media.send')
      ) {
        throw new ForbiddenException(
          'No tienes permiso para enviar archivos.',
        );
      }

      if (
        socialFileConversation.session.attentionStatus !==
        'human'
      ) {
        throw new BadRequestException(
          'La conversación debe estar tomada por un asesor para enviar archivos.',
        );
      }

      if (!file?.buffer?.length) {
        throw new BadRequestException(
          'Selecciona un archivo antes de enviarlo.',
        );
      }

      const socialMimeType =
        file.mimetype
          ?.split(';')[0]
          .trim()
          .toLowerCase() ||
        'application/octet-stream';

      const socialIsVideo =
        socialMimeType.startsWith('video/');

      try {
        await this.metaSocialMessagingService.sendAdvisorMedia({
          companyId: socialFileProfile.id,
          sessionId,
          buffer: file.buffer,
          mimeType: socialMimeType,
          filename:
            file.originalname ||
            (socialIsVideo ? 'video.mp4' : 'archivo'),
          mediaType:
            socialIsVideo
              ? 'video'
              : 'document',
          caption,
          advisorName: socialFileActor.fullName,
        });
      } catch (error) {
        const detail =
          error instanceof Error
            ? error.message
            : 'No se pudo enviar el archivo.';

        throw new BadRequestException(
          detail.slice(0, 900),
        );
      }

      return {
        ok: true,
        conversation:
          await this.metaSocialInboxService.getConversation(
            socialFileCompany,
            sessionId,
          ),
      };
    }


    const conversation =
      await this.conversationMemoryService.getInboxConversation(
        this.requiredCompany(company),
        sessionId,
      );

    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    this.assertManageOwn(
      actor,
      conversation.session,
      'inbox.reply',
    );

    if (
      !actor.isFullAccess &&
      !actor.permissions.has('inbox.media.send')
    ) {
      throw new ForbiddenException(
        'No tienes permiso para enviar archivos.',
      );
    }

    if (conversation.session.attentionStatus !== 'human') {
      throw new BadRequestException(
        'La conversación debe estar tomada por un asesor para enviar archivos.',
      );
    }

    if (!file?.buffer?.length) {
      throw new BadRequestException(
        'Selecciona un archivo antes de enviarlo.',
      );
    }

    const mimeType =
      file.mimetype?.split(';')[0].trim().toLowerCase() ||
      'application/octet-stream';

    const isVideo = mimeType.startsWith('video/');

    let sent;

    try {
      sent = await this.whatsappMessagingService.sendFile(
        conversation.company.id,
        conversation.session.customerPhone,
        {
          buffer: file.buffer,
          mimeType,
          filename:
            file.originalname ||
            (isVideo ? 'video.mp4' : 'archivo'),
          caption,
        },
      );
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : 'No se pudo enviar el archivo.';

      console.error(
        'No se pudo enviar el archivo del asesor:',
        error,
      );

      throw new BadRequestException(detail.slice(0, 900));
    }

    const cleanCaption = caption.trim().slice(0, 1024);

    const messageText = cleanCaption
      ? `${isVideo ? '🎥 Video' : '📎 Archivo'} enviado: ${cleanCaption}`
      : `${isVideo ? '🎥 Video enviado.' : `📎 Archivo enviado: ${file.originalname || 'archivo'}`}`;

    await this.conversationMemoryService.saveMessage({
      companyId: conversation.company.id,
      sessionId: conversation.session.id,
      customerPhone: conversation.session.customerPhone,
      message: messageText,
      sender: 'assistant',
      authorType: 'advisor',
      aiResponse: null,
      providerMessageId: sent.messageId,
      messageType: isVideo ? 'video' : 'document',
      mediaId: sent.mediaId,
      mediaMimeType: sent.mimeType,
      mediaFilename: sent.normalizedFilename || file.originalname || 'archivo',
      mediaVoice: false,
    });

    try {
      await this.conversationMemoryService.persistIncomingMedia({
        companyId: conversation.company.id,
        sessionId: conversation.session.id,
        mediaId: sent.mediaId,
        providerMessageId: sent.messageId,
        buffer: sent.normalizedBuffer || file.buffer,
        mimeType: sent.mimeType,
        filename: sent.normalizedFilename || file.originalname || 'archivo',
      });
    } catch (storageError) {
      // Meta already accepted the file: do not misreport a failed send and risk duplicates.
      console.error('[ChatPro][outbound-file] Archivo enviado pero sin copia permanente:', storageError);
    }

    await this.conversationMemoryService.touchSession(
      conversation.session.id,
    );

    return {
      ok: true,
      conversation:
        await this.conversationMemoryService.getInboxConversation(
          conversation.company.slug,
          conversation.session.id,
        ),
    };
  }

  @Get(':sessionId/messages/:messageId/media')
  async getMessageMedia(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
    @Param('messageId') messageId = '',
    @Res() response: Response,
  ) {
    this.authorize(key);

    const socialMediaCompanySlug =
      this.requiredCompany(company);

    const socialMediaProfile =
      await this.conversationMemoryService.getCompanyProfile(
        socialMediaCompanySlug,
      );

    const socialMediaCompany = {
      id: socialMediaProfile.id,
      slug: socialMediaProfile.slug,
      name: socialMediaProfile.name,
    };

    const socialMediaConversation =
      await this.metaSocialInboxService.getConversation(
        socialMediaCompany,
        sessionId,
      );

    if (socialMediaConversation) {
      const client =
        this.supabaseService.getClient();

      const { data: mediaRow, error: mediaError } =
        await client
          .from('social_conversations')
          .select(
            'id, session_id, media_url, message_type',
          )
          .eq('id', messageId)
          .eq('session_id', sessionId)
          .eq('company_id', socialMediaProfile.id)
          .maybeSingle();

      if (mediaError) {
        throw new BadRequestException(
          `No se pudo consultar la multimedia social: ${mediaError.message}`,
        );
      }

      if (
        !mediaRow ||
        typeof mediaRow.media_url !== 'string' ||
        !mediaRow.media_url.trim()
      ) {
        throw new BadRequestException(
          'Este mensaje social no tiene multimedia disponible.',
        );
      }

      const location =
        mediaRow.media_url.trim();

      if (
        location.startsWith('https://') ||
        location.startsWith('http://')
      ) {
        const remote =
          await fetch(location);

        if (!remote.ok) {
          throw new BadRequestException(
            'No se pudo descargar la multimedia social.',
          );
        }

        const buffer =
          Buffer.from(
            await remote.arrayBuffer(),
          );

        response.setHeader(
          'content-type',
          remote.headers.get('content-type') ||
            'application/octet-stream',
        );

        return response.send(buffer);
      }

      const { data: stored, error: storedError } =
        await client.storage
          .from('chatpro-media')
          .download(location);

      if (storedError || !stored) {
        throw new BadRequestException(
          `No se pudo abrir la multimedia social: ${
            storedError?.message || 'archivo no disponible'
          }`,
        );
      }

      const buffer =
        Buffer.from(
          await stored.arrayBuffer(),
        );

      response.setHeader(
        'content-type',
        stored.type || 'application/octet-stream',
      );

      return response.send(buffer);
    }

    const conversation =
      await this.conversationMemoryService.getInboxConversation(
        this.requiredCompany(company),
        sessionId,
      );
    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    this.assertView(actor, conversation.session);

    const { data: row, error } = await this.supabaseService
      .getClient()
      .from('conversations')
      .select(
        'id, company_id, session_id, message_type, media_id, media_mime_type, media_storage_path',
      )
      .eq('id', messageId)
      .eq('company_id', conversation.company.id)
      .eq('session_id', conversation.session.id)
      .maybeSingle();

    if (error) {
      throw new BadRequestException(
        `No se pudo consultar el archivo: ${error.message}`,
      );
    }

    if (
      !row ||
      !['audio', 'image', 'video', 'document'].includes(row.message_type) ||
      (typeof row.media_storage_path !== 'string' &&
        (typeof row.media_id !== 'string' || !row.media_id.trim()))
    ) {
      throw new BadRequestException(
        'El mensaje no tiene un archivo disponible.',
      );
    }

    let media: {
      buffer: Buffer;
      mimeType: string;
      filename: string;
    };

    try {
      if (
        typeof row.media_storage_path === 'string' &&
        row.media_storage_path.trim()
      ) {
        const { data, error: storageError } = await this.supabaseService
          .getClient()
          .storage.from('chatpro-media')
          .download(row.media_storage_path.trim());

        if (storageError || !data) {
          throw new Error(
            storageError?.message || 'No se encontró el archivo permanente.',
          );
        }

        media = {
          buffer: Buffer.from(await data.arrayBuffer()),
          mimeType: resolveInboxMediaMimeType(
            row.message_type,
            data.type,
            row.media_mime_type,
          ),
          filename: resolveInboxMediaFilename(
            row.message_type,
            row.media_storage_path,
          ),
        };
      } else {
        media = await this.whatsappMessagingService.downloadRawMedia(
          conversation.company.id,
          row.media_id,
          resolveInboxMediaMimeType(row.message_type, null, row.media_mime_type),
        );
      }
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : 'No se pudo descargar el archivo.';

      console.error('No se pudo abrir el archivo del mensaje:', error);
      throw new BadRequestException(detail.slice(0, 900));
    }

    response.setHeader(
      'Content-Type',
      media.mimeType ||
        row.media_mime_type ||
        (row.message_type === 'image' ? 'image/jpeg' : 'audio/ogg'),
    );
    response.setHeader('Content-Length', String(media.buffer.length));
    response.setHeader(
      'Content-Disposition',
      `inline; filename="${media.filename.replace(/"/g, '')}"`,
    );
    response.setHeader('Cache-Control', 'private, max-age=3600');
    return response.status(200).send(media.buffer);
  }

  @Post(':sessionId/templates')
  @HttpCode(200)
  async sendAdvisorTemplate(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Param('sessionId') sessionId = '',
    @Body() body: InboxBody = {},
  ) {
    this.authorize(key);

    const conversation =
      await this.conversationMemoryService.getInboxConversation(
        this.requiredCompany(company),
        sessionId,
      );
    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    if (
      !actor.isFullAccess &&
      !actor.permissions.has('inbox.templates.send')
    ) {
      throw new ForbiddenException(
        'No tienes permiso para usar plantillas de WhatsApp.',
      );
    }

    const settings = await this.getAiTakeSettings(conversation.company.id);
    const availability = this.takeAvailability(
      actor,
      conversation.session,
      settings,
    );

    if (conversation.session.attentionStatus === 'human') {
      this.assertManageOwn(
        actor,
        conversation.session,
        'inbox.templates.send',
      );
    } else if (!actor.isFullAccess && !availability.takeAvailable) {
      throw new ForbiddenException(
        availability.takeBlockedReason ||
          'No puedes reabrir esta conversación.',
      );
    }

    const templateId = this.readText(body.templateId);

    if (!templateId) {
      throw new BadRequestException('Selecciona una plantilla aprobada.');
    }

    const variables = this.readTemplateVariables(body.variables);
    const { data: template, error: templateError } = await this.supabaseService
      .getClient()
      .from('company_whatsapp_templates')
      .select('id,name,language,status,components')
      .eq('company_id', conversation.company.id)
      .eq('id', templateId)
      .maybeSingle();

    if (templateError) {
      throw new BadRequestException(
        `No se pudo validar la plantilla: ${templateError.message}`,
      );
    }

    if (!template) {
      throw new BadRequestException(
        'La plantilla no pertenece a esta empresa o ya no existe.',
      );
    }

    if (this.readText(template.status).toUpperCase() !== 'APPROVED') {
      throw new BadRequestException(
        'La plantilla ya no está aprobada en Meta. Sincronízala antes de enviarla.',
      );
    }

    const templateName = this.readText(template.name);
    const language = this.readText(template.language);

    if (!templateName || !language) {
      throw new BadRequestException(
        'La plantilla no tiene nombre o idioma válido.',
      );
    }

    const prepared = this.prepareManualTemplate(template.components, variables);
    const sent = await this.whatsappMessagingService.sendTemplateComponents(
      conversation.company.id,
      conversation.session.customerPhone,
      templateName,
      language,
      prepared.components,
    );

    const historyMessage = [
      `Plantilla enviada: ${templateName}`,
      prepared.preview,
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 8000);

    await this.conversationMemoryService.saveMessage({
      companyId: conversation.company.id,
      sessionId: conversation.session.id,
      customerPhone: conversation.session.customerPhone,
      message: historyMessage,
      sender: 'assistant',
      authorType: 'advisor',
      aiResponse: null,
      providerMessageId: sent.messageId,
    });
    await this.conversationMemoryService.touchSession(conversation.session.id);

    const advisor = actor.userId
      ? {
          userId: actor.userId,
          fullName: actor.fullName,
        }
      : await this.resolveBootstrapOwner(conversation.company.id);

    let warning = '';

    try {
      if (
        conversation.session.attentionStatus !== 'human' ||
        conversation.session.assignedToUserId !== advisor.userId
      ) {
        await this.conversationMemoryService.takeConversation(
          conversation.session.id,
          advisor,
        );
      }
    } catch (error) {
      warning =
        'La plantilla fue enviada y quedó registrada, pero no se pudo tomar automáticamente la conversación. Tómala manualmente para continuar.';
      console.error(
        'La plantilla se envió, pero no se pudo tomar la conversación:',
        error,
      );
    }

    return {
      ok: true,
      messageId: sent.messageId,
      warning: warning || null,
      conversation: await this.conversationMemoryService.getInboxConversation(
        conversation.company.slug,
        conversation.session.id,
      ),
    };
  }

  @Post(':sessionId/messages')
  @HttpCode(200)
  async sendAdvisorMessage(
    @Headers('x-chatpro-inbox-key') key = '',
    @Headers('x-chatpro-session-type') sessionType = '',
    @Headers('x-chatpro-user-id') userId = '',
    @Headers('x-chatpro-user-name') fullName = '',
    @Headers('x-chatpro-company-id') headerCompanyId = '',
    @Headers('x-chatpro-role-key') roleKey = '',
    @Query('company') company = '',
    @Query('returnConversation') returnConversation = 'true',
    @Param('sessionId') sessionId = '',
    @Body() body: InboxBody = {},
  ) {
    this.authorize(key);

    const companySlug =
      this.requiredCompany(company);

    const profile =
      await this.conversationMemoryService.getCompanyProfile(
        companySlug,
      );

    const companyInfo = {
      id: profile.id,
      slug: profile.slug,
      name: profile.name,
    };

    const socialConversation =
      await this.metaSocialInboxService.getConversation(
        companyInfo,
        sessionId,
        '', '', '20',
      );

    const conversation =
      socialConversation ??
      (await this.conversationMemoryService.getInboxConversation(
        companySlug,
        sessionId,
        '', '', '20',
      ));

    const actor = await this.actor(
      sessionType,
      userId,
      fullName,
      headerCompanyId,
      roleKey,
      conversation.company.id,
    );

    this.assertManageOwn(
      actor,
      conversation.session,
      'inbox.reply',
    );

    if (
      conversation.session.attentionStatus !== 'human'
    ) {
      throw new BadRequestException(
        'La conversación debe estar tomada por un asesor para responder.',
      );
    }

    const message =
      this.readText(body.message);

    if (!message) {
      throw new BadRequestException(
        'Escribe un mensaje antes de enviarlo.',
      );
    }

    const replyToProviderMessageId = this.readText(body.replyToProviderMessageId);
    if (replyToProviderMessageId.length > 200) {
      throw new BadRequestException('El mensaje citado tiene un identificador inválido.');
    }

    // The WhatsApp context ID must be an actual customer's message in this
    // company's current session. Never trust a message ID supplied by the UI.
    let replyToMessage: string | null = null;
    if (replyToProviderMessageId) {
      if (socialConversation) {
        throw new BadRequestException(
          'La respuesta citada de este tipo de canal todavía no está habilitada.',
        );
      }
      const { data: original, error: replyError } = await this.supabaseService
        .getClient()
        .from('conversations')
        .select('message')
        .eq('company_id', conversation.company.id)
        .eq('session_id', conversation.session.id)
        .eq('provider_message_id', replyToProviderMessageId)
        .eq('author_type', 'customer')
        .maybeSingle();

      if (replyError) {
        throw new BadRequestException('No se pudo verificar el mensaje al que deseas responder.');
      }
      if (!original) {
        throw new BadRequestException(
          'Ese mensaje no pertenece al cliente de esta conversación. Vuelve a seleccionarlo.',
        );
      }
      replyToMessage = this.readText(original.message).slice(0, 600) || 'Mensaje del cliente';
    }

    if (socialConversation) {
      let sent: { messageId: string | null; persistenceWarning?: string };
      try {
        sent = await this.metaSocialMessagingService.sendAdvisorText({
          companyId: conversation.company.id,
          sessionId: conversation.session.id,
          message,
          advisorName: actor.fullName,
        });
      } catch (error) {
        const detail =
          error instanceof Error
            ? error.message
            : 'Meta rechazó el mensaje.';

        throw new BadRequestException(detail.slice(0, 900));
      }

      if (returnConversation === 'false') {
        // The fast inbox client already has a local message bubble and polls
        // for delivery receipts. Don't reload the whole chat on every send.
        return {
          ok: true,
          providerMessageId: sent.messageId,
          persistenceWarning: sent.persistenceWarning,
        };
      }

      // Never turn an already accepted Meta send into a client-side
      // "failed send" just because the follow-up history read timed out.
      let refreshed: Awaited<ReturnType<MetaSocialInboxService['getConversation']>> = null;
      let persistenceWarning = sent.persistenceWarning;
      try {
        refreshed = await this.metaSocialInboxService.getConversation(
          companyInfo,
          sessionId,
        );
      } catch (error) {
        console.error('[ChatPro][social] message accepted; refresh failed', {
          sessionId,
          error,
        });
        persistenceWarning ??=
          'Meta aceptó el mensaje, pero no se pudo actualizar la bandeja. Comprueba el chat antes de reenviarlo.';
      }

      return {
        ok: true,
        providerMessageId: sent.messageId,
        persistenceWarning,
        conversation: refreshed,
      };
    }

    const sent =
      await this.whatsappMessagingService.sendText(
        conversation.company.id,
        conversation.session.customerPhone,
        message,
        replyToProviderMessageId || null,
      );

    await this.conversationMemoryService.saveMessage({
      companyId: conversation.company.id,
      sessionId: conversation.session.id,
      customerPhone:
        conversation.session.customerPhone,
      message,
      sender: 'assistant',
      authorType: 'advisor',
      aiResponse: null,
      providerMessageId: sent.messageId,
      replyToProviderMessageId: replyToProviderMessageId || null,
      replyToMessage,
    });

    await this.conversationMemoryService.touchSession(
      conversation.session.id,
    );

    if (returnConversation === 'false') {
      return {
        ok: true,
        providerMessageId: sent.messageId,
      };
    }
    return {
      ok: true,
      conversation:
        await this.conversationMemoryService.getInboxConversation(
          conversation.company.slug,
          conversation.session.id,
        ),
    };
  }

  private readTemplateVariables(value: unknown): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {};
    }

    const result: Record<string, string> = {};

    for (const [rawKey, rawValue] of Object.entries(value).slice(0, 80)) {
      const key = rawKey.trim().slice(0, 80);
      const text =
        typeof rawValue === 'string'
          ? rawValue
              .replace(/\u0000/g, '')
              .trim()
              .slice(0, 2000)
          : '';

      if (key && text) {
        result[key] = text;
      }
    }

    return result;
  }

  private templateObjectList(value: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(value)) {
      return [];
    }

    return value.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    );
  }

  private templatePlaceholderKeys(value: unknown): string[] {
    const text = typeof value === 'string' ? value : '';
    const keys: string[] = [];
    const seen = new Set<string>();
    const expression = /\{\{\s*([^{}]+?)\s*\}\}/g;

    for (const match of text.matchAll(expression)) {
      const key = match[1]?.trim();

      if (key && !seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }

    return keys;
  }

  private templateTextParameter(
    key: string,
    value: string,
  ): Record<string, unknown> {
    return /^\d+$/.test(key)
      ? {
          type: 'text',
          text: value,
        }
      : {
          type: 'text',
          text: value,
          parameter_name: key,
        };
  }

  private prepareManualTemplate(
    rawComponents: unknown,
    variables: Record<string, string>,
  ): {
    components: Array<Record<string, unknown>>;
    preview: string;
  } {
    const components = this.templateObjectList(rawComponents);
    const outgoing: Array<Record<string, unknown>> = [];
    const previewParts: string[] = [];
    const required: string[] = [];
    const requiredSet = new Set<string>();

    const requireKeys = (keys: string[]) => {
      for (const key of keys) {
        if (!requiredSet.has(key)) {
          requiredSet.add(key);
          required.push(key);
        }
      }
    };

    const render = (value: unknown) => {
      let text = typeof value === 'string' ? value.trim() : '';

      for (const key of this.templatePlaceholderKeys(text)) {
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(
          new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, 'g'),
          variables[key] || `[Variable ${key}]`,
        );
      }

      return text;
    };

    for (const component of components) {
      const type = this.readText(component.type).toUpperCase();
      const text = this.readText(component.text);

      if (type === 'HEADER') {
        const format = this.readText(component.format).toUpperCase();

        if (format && format !== 'TEXT' && format !== 'NONE') {
          throw new BadRequestException(
            'Esta plantilla requiere una imagen, video, documento o ubicación en el encabezado. Ese tipo de plantilla todavía no puede enviarse manualmente desde la bandeja.',
          );
        }

        const keys = this.templatePlaceholderKeys(text);
        requireKeys(keys);

        if (keys.length) {
          outgoing.push({
            type: 'header',
            parameters: keys.map((key) =>
              this.templateTextParameter(key, variables[key] || ''),
            ),
          });
        }

        const rendered = render(text);
        if (rendered) previewParts.push(rendered);
        continue;
      }

      if (type === 'BODY') {
        const keys = this.templatePlaceholderKeys(text);
        requireKeys(keys);

        if (keys.length) {
          outgoing.push({
            type: 'body',
            parameters: keys.map((key) =>
              this.templateTextParameter(key, variables[key] || ''),
            ),
          });
        }

        const rendered = render(text);
        if (rendered) previewParts.push(rendered);
        continue;
      }

      if (type === 'FOOTER') {
        const rendered = render(text);
        if (rendered) previewParts.push(rendered);
        continue;
      }

      if (type === 'BUTTONS') {
        const buttons = this.templateObjectList(component.buttons);

        buttons.forEach((button, index) => {
          const buttonType = this.readText(button.type).toUpperCase();
          const label = this.readText(button.text);
          const url = this.readText(button.url);

          if (label) {
            previewParts.push(`[Botón: ${label}]`);
          }

          if (buttonType === 'URL') {
            const keys = this.templatePlaceholderKeys(url);
            requireKeys(keys);

            if (keys.length) {
              outgoing.push({
                type: 'button',
                sub_type: 'url',
                index: String(index),
                parameters: keys.map((key) => ({
                  type: 'text',
                  text: variables[key] || '',
                })),
              });
            }
          }
        });
      }
    }

    const missing = required.filter((key) => !variables[key]?.trim());

    if (missing.length) {
      throw new BadRequestException(
        `Faltan valores para ${
          missing.length === 1
            ? `la variable ${missing[0]}`
            : `las variables ${missing.join(', ')}`
        }.`,
      );
    }

    return {
      components: outgoing,
      preview: previewParts.join('\n\n').slice(0, 6500),
    };
  }

  private async actor(
    sessionType: string,
    userId: string,
    fullName: string,
    headerCompanyId: string,
    roleKey: string,
    companyId: string,
  ): Promise<Actor> {
    const type = sessionType.trim().toLowerCase(),
      id = userId.trim(),
      name = fullName.trim(),
      role = roleKey.trim().toLowerCase();

    // La sesión bootstrap es el propietario durante la configuración inicial.
    // Solo se acepta como owner y para la empresa firmada por la web.
    if (type === 'bootstrap') {
      if (role !== 'owner' || headerCompanyId.trim() !== companyId)
        throw new UnauthorizedException('Sesión inicial no válida.');
      return {
        userId: '',
        fullName: name || 'Configuración inicial',
        permissions: new Set<string>(),
        isFullAccess: true,
      };
    }

    if (type !== 'user' || !id || !name || headerCompanyId.trim() !== companyId)
      throw new UnauthorizedException('Sesión de asesor no válida.');
    const c = this.supabaseService.getClient();
    const { data: membership, error: me } = await c
      .from('company_memberships')
      .select('role_id,active')
      .eq('company_id', companyId)
      .eq('user_id', id)
      .maybeSingle();
    if (me || !membership?.active || !membership.role_id)
      throw new UnauthorizedException(
        'Tu acceso a esta empresa no está activo.',
      );
    const { data: links, error: le } = await c
      .from('app_role_permissions')
      .select('permission_id')
      .eq('role_id', membership.role_id);
    if (le)
      throw new BadRequestException(
        `No se pudieron validar tus permisos: ${le.message}`,
      );
    const ids = (links ?? [])
      .map((x: any) => x.permission_id)
      .filter((x: unknown): x is string => typeof x === 'string');
    const { data: rows, error: pe } = ids.length
      ? await c.from('app_permissions').select('key').in('id', ids)
      : { data: [], error: null };
    if (pe)
      throw new BadRequestException(
        `No se pudieron cargar tus permisos: ${pe.message}`,
      );
    const permissions = new Set(
      (rows ?? [])
        .map((x: any) => x.key)
        .filter((x: unknown): x is string => typeof x === 'string'),
    );
    if (!permissions.has('inbox.view'))
      throw new ForbiddenException('No tienes permiso para ver la bandeja.');
    return {
      userId: id,
      fullName: name,
      permissions,
      isFullAccess: role === 'owner' || role === 'admin',
    };
  }
  private async resolveBootstrapOwner(
    companyId: string,
  ): Promise<{ userId: string; fullName: string }> {
    const c = this.supabaseService.getClient();

    const { data: memberships, error: membershipError } = await c
      .from('company_memberships')
      .select('user_id,role_id')
      .eq('company_id', companyId)
      .eq('active', true);

    if (membershipError)
      throw new BadRequestException(
        `No se pudo resolver el propietario: ${membershipError.message}`,
      );

    const rows = (memberships ?? []).filter(
      (row: any) =>
        typeof row.user_id === 'string' && typeof row.role_id === 'string',
    );
    const roleIds = rows.map((row: any) => row.role_id);

    if (!roleIds.length)
      throw new ForbiddenException(
        'No hay un propietario activo configurado para tomar conversaciones.',
      );

    const { data: roles, error: rolesError } = await c
      .from('app_roles')
      .select('id,key')
      .in('id', roleIds);

    if (rolesError)
      throw new BadRequestException(
        `No se pudieron cargar los roles: ${rolesError.message}`,
      );

    const ownerRoleIds = new Set(
      (roles ?? [])
        .filter((role: any) => role?.key === 'owner')
        .map((role: any) => role.id)
        .filter((id: unknown): id is string => typeof id === 'string'),
    );

    const owner = rows.find((row: any) => ownerRoleIds.has(row.role_id));

    if (!owner)
      throw new ForbiddenException(
        'No hay un propietario activo configurado para tomar conversaciones.',
      );

    const { data: profile, error: profileError } = await c
      .from('app_profiles')
      .select('full_name')
      .eq('user_id', owner.user_id)
      .maybeSingle();

    if (profileError)
      throw new BadRequestException(
        `No se pudo cargar el propietario: ${profileError.message}`,
      );

    return {
      userId: owner.user_id,
      fullName:
        typeof profile?.full_name === 'string' && profile.full_name.trim()
          ? profile.full_name.trim()
          : 'Propietario',
    };
  }

  private async listTransferTargets(
    companyId: string,
    excludeUserId: string = '',
  ): Promise<Array<{ userId: string; fullName: string; roleName: string }>> {
    const client = this.supabaseService.getClient();
    const { data: memberships, error: membershipsError } = await client
      .from('company_memberships')
      .select('user_id,role_id')
      .eq('company_id', companyId)
      .eq('active', true);

    if (membershipsError) {
      throw new BadRequestException(
        `No se pudieron consultar los asesores: ${membershipsError.message}`,
      );
    }

    const membershipRows = (memberships ?? []).filter(
      (item: any) =>
        typeof item?.user_id === 'string' &&
        typeof item?.role_id === 'string' &&
        item.user_id !== excludeUserId,
    );

    if (!membershipRows.length) return [];

    const roleIds = Array.from(
      new Set(membershipRows.map((item: any) => item.role_id)),
    );
    const userIds = membershipRows.map((item: any) => item.user_id);

    const { data: roles, error: rolesError } = await client
      .from('app_roles')
      .select('id,key,name')
      .in('id', roleIds);

    if (rolesError) {
      throw new BadRequestException(
        `No se pudieron consultar los roles: ${rolesError.message}`,
      );
    }

    const { data: links, error: linksError } = await client
      .from('app_role_permissions')
      .select('role_id,permission_id')
      .in('role_id', roleIds);

    if (linksError) {
      throw new BadRequestException(
        `No se pudieron consultar los permisos: ${linksError.message}`,
      );
    }

    const permissionIds = Array.from(
      new Set(
        (links ?? [])
          .map((item: any) => item.permission_id)
          .filter(
            (value: unknown): value is string => typeof value === 'string',
          ),
      ),
    );

    const permissionResult = permissionIds.length
      ? await client
          .from('app_permissions')
          .select('id,key')
          .in('id', permissionIds)
      : { data: [], error: null };

    if (permissionResult.error) {
      throw new BadRequestException(
        `No se pudieron cargar los permisos: ${permissionResult.error.message}`,
      );
    }

    const permissionKeyById = new Map<string, string>(
      (permissionResult.data ?? [])
        .filter(
          (item: any) =>
            typeof item?.id === 'string' && typeof item?.key === 'string',
        )
        .map((item: any) => [item.id, item.key]),
    );
    const permissionKeysByRole = new Map<string, Set<string>>();

    for (const link of links ?? []) {
      const roleId =
        typeof (link as any).role_id === 'string' ? (link as any).role_id : '';
      const permissionId =
        typeof (link as any).permission_id === 'string'
          ? (link as any).permission_id
          : '';
      const permissionKey = permissionKeyById.get(permissionId);

      if (!roleId || !permissionKey) continue;

      const current = permissionKeysByRole.get(roleId) ?? new Set<string>();
      current.add(permissionKey);
      permissionKeysByRole.set(roleId, current);
    }

    const roleById = new Map<string, { key: string; name: string }>(
      (roles ?? [])
        .filter(
          (item: any) =>
            typeof item?.id === 'string' &&
            typeof item?.key === 'string' &&
            typeof item?.name === 'string',
        )
        .map((item: any) => [
          item.id,
          { key: item.key.trim().toLowerCase(), name: item.name.trim() },
        ]),
    );

    const { data: profiles, error: profilesError } = await client
      .from('app_profiles')
      .select('user_id,full_name')
      .in('user_id', userIds);

    if (profilesError) {
      throw new BadRequestException(
        `No se pudieron consultar los perfiles: ${profilesError.message}`,
      );
    }

    const nameByUserId = new Map<string, string>(
      (profiles ?? [])
        .filter(
          (item: any) =>
            typeof item?.user_id === 'string' &&
            typeof item?.full_name === 'string' &&
            item.full_name.trim(),
        )
        .map((item: any) => [item.user_id, item.full_name.trim()]),
    );

    return membershipRows
      .filter((membership: any) => {
        const role = roleById.get(membership.role_id);
        if (!role) return false;
        if (role.key === 'owner' || role.key === 'admin') return true;
        const permissions = permissionKeysByRole.get(membership.role_id);
        return Boolean(
          permissions?.has('inbox.view') && permissions.has('inbox.reply'),
        );
      })
      .map((membership: any) => {
        const role = roleById.get(membership.role_id)!;
        return {
          userId: membership.user_id,
          fullName:
            nameByUserId.get(membership.user_id) ?? 'Usuario sin nombre',
          roleName: role.name || 'Asesor',
        };
      })
      .sort((left, right) =>
        left.fullName.localeCompare(right.fullName, 'es-CO'),
      );
  }

  private async resolveTransferTarget(
    companyId: string,
    targetUserId: string,
  ): Promise<{ userId: string; fullName: string; roleName: string }> {
    const targets = await this.listTransferTargets(companyId);
    const target = targets.find((item) => item.userId === targetUserId);

    if (!target) {
      throw new BadRequestException(
        'El asesor seleccionado no está activo o no tiene permisos para recibir conversaciones.',
      );
    }

    return target;
  }

  private async getAiTakeSettings(companyId: string): Promise<{
    advisorsCanTakeAi: boolean;
    aiTakeAfterMinutes: number;
  }> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('company_support_settings')
      .select('advisors_can_take_ai,ai_take_after_minutes')
      .eq('company_id', companyId)
      .maybeSingle();

    if (error) {
      throw new BadRequestException(
        `No se pudo cargar la configuración de chats de IA: ${error.message}`,
      );
    }

    const settings = data as {
      advisors_can_take_ai?: boolean | null;
      ai_take_after_minutes?: number | null;
    } | null;
    const configuredMinutes = Number(settings?.ai_take_after_minutes);

    return {
      advisorsCanTakeAi: settings?.advisors_can_take_ai === true,
      aiTakeAfterMinutes: Number.isInteger(configuredMinutes)
        ? configuredMinutes
        : 60,
    };
  }

  private takeAvailability(
    actor: Actor,
    session: ConversationSession | InboxSessionSummary,
    settings: {
      advisorsCanTakeAi: boolean;
      aiTakeAfterMinutes: number;
    },
  ): {
    takeAvailable: boolean;
    takeBlockedReason: string | null;
  } {
    if (session.attentionStatus === 'closed') {
      return {
        takeAvailable: false,
        takeBlockedReason: 'La conversación está finalizada.',
      };
    }

    const canTakeAll =
      actor.isFullAccess ||
      actor.permissions.has('inbox.take_all');

    const canTakeAi =
      canTakeAll ||
      actor.permissions.has('inbox.take_ai');

    const canTakeWaiting =
      canTakeAll ||
      actor.permissions.has('inbox.take_waiting');

    const hasLegacyTake =
      actor.permissions.has('inbox.take');

    if (session.attentionStatus === 'human') {
      if (
        session.assignedToUserId &&
        session.assignedToUserId === actor.userId
      ) {
        return {
          takeAvailable: false,
          takeBlockedReason:
            'Esta conversación ya está asignada a tu usuario.',
        };
      }

      if (canTakeAll) {
        return {
          takeAvailable: true,
          takeBlockedReason: null,
        };
      }

      return {
        takeAvailable: false,
        takeBlockedReason: session.assignedToUserId
          ? 'La conversación está asignada a otro asesor.'
          : 'La conversación ya está siendo atendida por una persona.',
      };
    }

    if (session.attentionStatus === 'waiting') {
      if (canTakeWaiting || hasLegacyTake) {
        return {
          takeAvailable: true,
          takeBlockedReason: null,
        };
      }

      return {
        takeAvailable: false,
        takeBlockedReason:
          'No tienes permiso para tomar conversaciones pendientes.',
      };
    }

    if (session.attentionStatus !== 'ai') {
      return {
        takeAvailable: false,
        takeBlockedReason: 'Esta conversación no está disponible.',
      };
    }

    if (canTakeAi) {
      return {
        takeAvailable: true,
        takeBlockedReason: null,
      };
    }

    if (!hasLegacyTake) {
      return {
        takeAvailable: false,
        takeBlockedReason:
          'No tienes permiso para tomar conversaciones de IA.',
      };
    }

    // Compatibilidad con inbox.take:
    // conserva exactamente la restricción histórica de empresa y tiempo.
    if (!settings.advisorsCanTakeAi) {
      return {
        takeAvailable: false,
        takeBlockedReason:
          'La empresa no permite que los asesores tomen chats atendidos por la IA.',
      };
    }

    const lastActivity = new Date(session.lastMessageAt).getTime();

    if (!Number.isFinite(lastActivity)) {
      return {
        takeAvailable: false,
        takeBlockedReason: 'No se pudo validar la última actividad.',
      };
    }

    const elapsedMinutes = Math.floor(
      (Date.now() - lastActivity) / 60000,
    );

    const remainingMinutes = Math.max(
      0,
      settings.aiTakeAfterMinutes - elapsedMinutes,
    );

    if (remainingMinutes > 0) {
      return {
        takeAvailable: false,
        takeBlockedReason:
          `La IA sigue activa. Podrás tomar esta conversación en ${remainingMinutes} minuto${remainingMinutes === 1 ? '' : 's'}.`,
      };
    }

    return {
      takeAvailable: true,
      takeBlockedReason: null,
    };
  }

  private isInternalTestSession(
    session: ConversationSession | InboxSessionSummary,
  ) {
    return session.customerPhone === INTERNAL_TEST_PHONE;
  }
  private inboxViewScope(actor: Actor, settings: { advisorsCanTakeAi: boolean }) {
    const has = (key: string) => actor.isFullAccess || actor.permissions.has(key);
    const takeAll = has('inbox.take_all');
    return {
      own: has('inbox.view_own') || has('inbox.view_team'),
      team: has('inbox.view_team') || takeAll,
      ai: has('inbox.view_ai') || takeAll || has('inbox.take_ai') || (has('inbox.take') && settings.advisorsCanTakeAi),
      waiting: has('inbox.view_waiting') || takeAll || has('inbox.take_waiting') || has('inbox.take'),
    };
  }
  private canView(actor: Actor, session: ConversationSession | InboxSessionSummary) {
    if (actor.isFullAccess) return true;
    const has = (key: string) => actor.permissions.has(key);
    if (session.context?.read_only_automation === true) return has('inbox.view_ai');
    if (session.attentionStatus === 'human' || session.attentionStatus === 'closed') {
      return has('inbox.view_team') || (session.assignedToUserId === actor.userId && has('inbox.view_own'));
    }
    if (session.attentionStatus === 'waiting') return has('inbox.view_waiting');
    if (session.attentionStatus === 'ai') return has('inbox.view_ai');
    return false;
  }
  private assertView(actor: Actor, session: ConversationSession) {
    if (!this.canView(actor, session))
      throw new ForbiddenException(
        'No tienes permiso para ver esta conversación.',
      );
  }
  private assertManageOwn(
    actor: Actor,
    session: ConversationSession,
    permission: string,
  ) {
    if (!actor.isFullAccess && !actor.permissions.has(permission))
      throw new ForbiddenException(
        'No tienes permiso para realizar esta acción.',
      );
    if (!actor.isFullAccess && session.assignedToUserId !== actor.userId)
      throw new ForbiddenException(
        'Solo puedes gestionar conversaciones asignadas a tu usuario.',
      );
  }
  private authorize(value: string) {
    const expected = process.env.CHATPRO_INBOX_KEY?.trim();
    if (!expected || value.trim() !== expected)
      throw new UnauthorizedException('No autorizado para usar la bandeja.');
  }
  private requiredCompany(value: string) {
    const company = value.trim().toLowerCase();
    if (!company) throw new BadRequestException('Falta la empresa.');
    return company;
  }
  private readText(value: unknown) {
    return typeof value === 'string' ? value.trim() : '';
  }
}
