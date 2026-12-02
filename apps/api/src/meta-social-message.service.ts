import { Injectable } from '@nestjs/common';
import { CompanyIntegrationService } from './company-integration.service';
import { IntegrationCredentialsService } from './integration-credentials.service';
import { SupabaseService } from './supabase.service';
import { MetaSocialAiService } from './meta-social-ai.service';
import { SocialAudioArchiveService } from './social-audio-archive.service';

type JsonObject = Record<string, unknown>;

@Injectable()
export class MetaSocialMessageService {
  private readonly socialConversationQueues =
    new Map<string, Promise<void>>();

  private readonly latestSocialInbound =
    new Map<
      string,
      {
        token: string;
        receivedAt: number;
      }
    >();

  private readonly pendingSocialTexts =
    new Map<string, string[]>();

  private readonly pendingInstagramImages =
    new Map<
      string,
      {
        companyId: string;
        instagramId: string;
        sessionId: string;
        recipientId: string;
        mediaUrl: string;
        credentialsEncrypted: string | null;
        setupSource?: string;
        apiVersion?: string;
        receivedAt: number;
      }
    >();

  private readonly pendingMessengerImages = new Map<string, {
    companyId: string;
    pageId: string;
    sessionId: string;
    recipientId: string;
    mediaUrl: string;
    credentialsEncrypted: string | null;
    receivedAt: number;
  }>();

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly companyIntegrationService: CompanyIntegrationService,
    private readonly credentialsService: IntegrationCredentialsService,
    private readonly socialAiService: MetaSocialAiService,
    private readonly socialAudioArchiveService: SocialAudioArchiveService,
  ) {}

  private markSocialInbound(
    conversationKey: string,
    token: string,
  ): void {
    this.latestSocialInbound.set(
      conversationKey,
      {
        token,
        receivedAt: Date.now(),
      },
    );
  }

  private appendPendingSocialText(
    conversationKey: string,
    text: string,
  ): void {
    const clean = text.trim();

    if (!clean) {
      return;
    }

    const current =
      this.pendingSocialTexts.get(conversationKey) ?? [];

    current.push(clean);

    this.pendingSocialTexts.set(
      conversationKey,
      current.slice(-8),
    );
  }

  private consumePendingSocialText(
    conversationKey: string,
    fallback: string,
  ): string {
    const pending =
      this.pendingSocialTexts.get(conversationKey) ?? [];

    this.pendingSocialTexts.delete(conversationKey);

    const combined =
      pending
        .map((item) => item.trim())
        .filter(Boolean)
        .join('\n');

    return combined || fallback.trim();
  }

  private isCurrentSocialInbound(
    conversationKey: string,
    token: string,
  ): boolean {
    return (
      this.latestSocialInbound.get(conversationKey)?.token ===
      token
    );
  }

  private async waitForSocialQuietWindow(
    conversationKey: string,
    token: string,
    waitMs = 3500,
  ): Promise<boolean> {
    const latest =
      this.latestSocialInbound.get(conversationKey);

    if (!latest || latest.token !== token) {
      return false;
    }

    const remainingMs = Math.max(
      0,
      waitMs - (Date.now() - latest.receivedAt),
    );

    if (remainingMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, remainingMs);
      });
    }

    return this.isCurrentSocialInbound(
      conversationKey,
      token,
    );
  }

  private enqueueSocialConversation(
    conversationKey: string,
    task: () => Promise<void>,
  ): void {
    const previous =
      this.socialConversationQueues.get(conversationKey) ??
      Promise.resolve();

    const next = previous
      .catch((error) => {
        console.error(
          `[ChatPro][social-queue] tarea anterior falló key=${conversationKey}`,
          error,
        );
      })
      .then(task);

    this.socialConversationQueues.set(
      conversationKey,
      next,
    );

    void next
      .catch((error) => {
        console.error(
          `[ChatPro][social-queue] tarea falló key=${conversationKey}`,
          error,
        );
      })
      .finally(() => {
        if (
          this.socialConversationQueues.get(
            conversationKey,
          ) === next
        ) {
          this.socialConversationQueues.delete(
            conversationKey,
          );
        }
      });
  }

  async processMessengerWebhook(bodyInput: unknown): Promise<void> {
    const body = this.record(bodyInput);

    if (body.object !== 'page' || !Array.isArray(body.entry)) {
      return;
    }

    for (const rawEntry of body.entry) {
      const entry = this.record(rawEntry);
      const pageId = this.text(entry.id);

      if (!pageId || !Array.isArray(entry.messaging)) {
        continue;
      }

      const integration =
        await this.companyIntegrationService.findActiveIntegrationByExternalId(
          'meta',
          'messenger',
          pageId,
        );

      if (!integration) {
        console.warn(
          `[ChatPro][Messenger] Página no conectada pageId=${pageId}`,
        );
        continue;
      }

      for (const rawEvent of entry.messaging) {
        const event = this.record(rawEvent);
        const sender = this.record(event.sender);
        const senderId = this.text(sender.id);

        if (!senderId || senderId === pageId) {
          continue;
        }

        const message = this.record(event.message);

        if (message.is_echo === true) {
          continue;
        }

        const providerMessageId = this.text(message.mid);

        let text = this.text(message.text);
        let messageType = 'text';
        let mediaUrl: string | null = null;

        const imageCaption = text;
        if (Array.isArray(message.attachments) && message.attachments.length) {
          const attachment = this.record(message.attachments[0]);
          const payload = this.record(attachment.payload);
          const attachmentType = this.text(attachment.type) || 'attachment';
          const attachmentUrl = this.text(payload.url) || null;
          if (attachmentType === 'image' && attachmentUrl) {
            messageType = 'image';
            mediaUrl = attachmentUrl;
            text = imageCaption
              ? `📷 Imagen recibida: ${imageCaption}`
              : '📷 Imagen recibida.';
          } else if (!text) {
            messageType = attachmentType;
            mediaUrl = attachmentUrl;
            text = messageType === 'audio'
              ? '🎵 Audio recibido.'
              : messageType === 'video'
                ? '🎥 Video recibido.'
                : '📎 Archivo recibido.';
          }
        }

        const postback = this.record(event.postback);

        if (!text && Object.keys(postback).length) {
          text =
            this.text(postback.title) ||
            this.text(postback.payload) ||
            'Interacción con botón.';

          messageType = 'postback';
        }

        if (!text) {
          continue;
        }

        const savedSessionId =
          await this.saveIncomingMessengerMessage({
            companyId: integration.companyId,
            pageId,
            senderId,
            providerMessageId: providerMessageId || null,
            message: text,
            messageType,
            mediaUrl,
            credentialsEncrypted: integration.credentialsEncrypted,
          });

        if (
          savedSessionId &&
          (messageType === 'text' || messageType === 'postback')
        ) {
          try {
            const socialConversationKey =
              `messenger:${pageId}:${senderId}`;

            const socialInboundToken =
              providerMessageId ||
              `messenger:${Date.now()}:${Math.random()}`;

            this.markSocialInbound(
              socialConversationKey,
              socialInboundToken,
            );

            this.appendPendingSocialText(
              socialConversationKey,
              text,
            );

            this.enqueueSocialConversation(
              socialConversationKey,
              async () => {
                const canReply =
                  await this.waitForSocialQuietWindow(
                    socialConversationKey,
                    socialInboundToken,
                  );

                if (!canReply) {
                  return;
                }

                const groupedCustomerMessage =
                  this.consumePendingSocialText(
                    socialConversationKey,
                    text,
                  );

                const pendingImage = this.pendingMessengerImages.get(socialConversationKey);
                if (pendingImage && Date.now() - pendingImage.receivedAt <= 15000) {
                  this.pendingMessengerImages.delete(socialConversationKey);
                  await this.socialAiService.replyToMessengerImage({
                    companyId: pendingImage.companyId,
                    pageId: pendingImage.pageId,
                    sessionId: pendingImage.sessionId,
                    recipientId: pendingImage.recipientId,
                    mediaUrl: pendingImage.mediaUrl,
                    caption: groupedCustomerMessage,
                    credentialsEncrypted: pendingImage.credentialsEncrypted,
                  });
                  return;
                }

                await this.socialAiService.replyToMessenger({
                  companyId: integration.companyId,
                  pageId,
                  sessionId: savedSessionId,
                  recipientId: senderId,
                  credentialsEncrypted: integration.credentialsEncrypted,
                  customerMessage: groupedCustomerMessage,
                });
              },
            );
          } catch (error) {
            console.error(
              '[ChatPro][Messenger] Sofia no pudo responder:',
              error,
            );
          }
        }
        if (savedSessionId && messageType === 'image' && mediaUrl) {
          const socialConversationKey = `messenger:${pageId}:${senderId}`;
          const socialInboundToken = providerMessageId ||
            `messenger-image:${Date.now()}:${Math.random()}`;
          this.markSocialInbound(socialConversationKey, socialInboundToken);
          this.pendingMessengerImages.set(socialConversationKey, {
            companyId: integration.companyId,
            pageId,
            sessionId: savedSessionId,
            recipientId: senderId,
            mediaUrl,
            credentialsEncrypted: integration.credentialsEncrypted,
            receivedAt: Date.now(),
          });
          if (imageCaption) {
            this.appendPendingSocialText(socialConversationKey, imageCaption);
          }
          this.enqueueSocialConversation(socialConversationKey, async () => {
            const canReply = await this.waitForSocialQuietWindow(
              socialConversationKey, socialInboundToken,
            );
            if (!canReply) return;
            const pending = this.pendingMessengerImages.get(socialConversationKey);
            if (!pending) return;
            this.pendingMessengerImages.delete(socialConversationKey);
            await this.socialAiService.replyToMessengerImage({
              companyId: pending.companyId,
              pageId: pending.pageId,
              sessionId: pending.sessionId,
              recipientId: pending.recipientId,
              mediaUrl: pending.mediaUrl,
              caption: this.consumePendingSocialText(socialConversationKey, '') || undefined,
              credentialsEncrypted: pending.credentialsEncrypted,
            });
          });
        }
      }
    }
  }


  async processInstagramWebhook(bodyInput: unknown): Promise<void> {
    const body = this.record(bodyInput);

    console.log(
      `[ChatPro][Instagram] webhook recibido object=${this.text(body.object) || 'sin-object'}`,
    );

    if (!Array.isArray(body.entry)) {
      return;
    }

    for (const rawEntry of body.entry) {
      const entry = this.record(rawEntry);
      const instagramId = this.text(entry.id);

      if (!instagramId) {
        continue;
      }

      const integration =
        await this.companyIntegrationService.findActiveIntegrationByExternalId(
          'meta',
          'instagram',
          instagramId,
        );

      if (!integration) {
        console.warn(
          `[ChatPro][Instagram] Cuenta no conectada instagramId=${instagramId}`,
        );
        continue;
      }

      const events: JsonObject[] = [];

      // Formato de mensajería clásico:
      // entry[].messaging[]
      if (Array.isArray(entry.messaging)) {
        for (const rawEvent of entry.messaging) {
          events.push(this.record(rawEvent));
        }
      }

      // Formato Webhooks del objeto Instagram:
      // entry[].changes[].field === "messages"
      // entry[].changes[].value
      if (Array.isArray(entry.changes)) {
        for (const rawChange of entry.changes) {
          const change = this.record(rawChange);

          if (this.text(change.field) !== 'messages') {
            continue;
          }

          const value = this.record(change.value);

          if (Object.keys(value).length) {
            events.push(value);
          }
        }
      }

      if (!events.length) {
        console.log(
          `[ChatPro][Instagram] webhook sin eventos de messages instagramId=${instagramId}`,
        );
        continue;
      }

      for (const event of events) {
        const sender = this.record(event.sender);
        const recipient = this.record(event.recipient);

        const senderId = this.text(sender.id);
        const recipientId = this.text(recipient.id);

        if (
          !senderId ||
          senderId === instagramId
        ) {
          continue;
        }

        if (
          recipientId &&
          recipientId !== instagramId
        ) {
          console.log(
            `[ChatPro][Instagram] evento ignorado recipient=${recipientId} instagramId=${instagramId}`,
          );
          continue;
        }

        const message = this.record(event.message);

        if (message.is_echo === true) {
          continue;
        }

        const providerMessageId =
          this.text(message.mid);

        let text =
          this.text(message.text);

        let messageType = 'text';
        let mediaUrl: string | null = null;

        const imageCaption = text;
        if (Array.isArray(message.attachments) && message.attachments.length) {
          const attachment = this.record(message.attachments[0]);
          const payload = this.record(attachment.payload);
          const type = this.text(attachment.type) || 'attachment';
          const url = this.text(payload.url) || null;
          if (type === 'image' && url) {
            messageType = 'image';
            mediaUrl = url;
            text = imageCaption
              ? `📷 Imagen recibida: ${imageCaption}`
              : '📷 Imagen recibida.';
          } else if (!text) {
            messageType = type;
            mediaUrl = url;
            text = type === 'audio' ? '🎵 Audio recibido.'
              : type === 'video' ? '🎥 Video recibido.'
              : '📎 Archivo recibido.';
          }
        }

        const postback =
          this.record(event.postback);

        if (
          !text &&
          Object.keys(postback).length
        ) {
          text =
            this.text(postback.title) ||
            this.text(postback.payload) ||
            'Interacción con botón.';

          messageType = 'postback';
        }

        if (!text) {
          console.log(
            `[ChatPro][Instagram] evento sin contenido utilizable sender=${senderId}`,
          );
          continue;
        }

        console.log(
          `[ChatPro][Instagram] mensaje entrante sender=${senderId} type=${messageType}`,
        );

        const savedSessionId =
          await this.saveIncomingInstagramMessage({
            companyId: integration.companyId,
            instagramId,
            senderId,
            providerMessageId:
              providerMessageId || null,
            message: text,
            messageType,
            mediaUrl,
            credentialsEncrypted:
              integration.credentialsEncrypted,
            setupSource:
              typeof integration.config.setup_source === 'string'
                ? integration.config.setup_source
                : '',
            apiVersion:
              typeof integration.config.api_version === 'string'
                ? integration.config.api_version
                : '',
          });

        if (
          savedSessionId &&
          messageType === 'audio' &&
          mediaUrl &&
          providerMessageId
        ) {
          // Signed Instagram CDN links are temporary. Store incoming audio
          // before it becomes inaccessible, with tenant-scoped private media.
          try {
            await this.socialAudioArchiveService.archiveInstagramAudio({
              companyId: integration.companyId,
              sessionId: savedSessionId,
              providerMessageId,
              remoteUrl: mediaUrl,
            });
          } catch (archiveError) {
            // Preserve the incoming message even when Meta's media has
            // already expired or its storage copy is temporarily unavailable.
            console.warn(
              '[ChatPro][Instagram][audio] No se pudo archivar nota de voz: ' +
                (archiveError instanceof Error ? archiveError.message : 'error desconocido'),
            );
          }
        }

        if (
          savedSessionId &&
          (
            messageType === 'text' ||
            messageType === 'postback'
          )
        ) {
          try {
            const socialConversationKey =
              `instagram:${instagramId}:${senderId}`;

            const socialInboundToken =
              providerMessageId ||
              `instagram:${Date.now()}:${Math.random()}`;

            this.markSocialInbound(
              socialConversationKey,
              socialInboundToken,
            );

            this.appendPendingSocialText(
              socialConversationKey,
              text,
            );

            this.enqueueSocialConversation(
              socialConversationKey,
              async () => {
                const canReply =
                  await this.waitForSocialQuietWindow(
                    socialConversationKey,
                    socialInboundToken,
                  );

                if (!canReply) {
                  return;
                }

                const groupedCustomerMessage =
                  this.consumePendingSocialText(
                    socialConversationKey,
                    text,
                  );

                const pendingImage =
                  this.pendingInstagramImages.get(
                    socialConversationKey,
                  );

                if (
                  pendingImage &&
                  Date.now() - pendingImage.receivedAt <= 15000
                ) {
                  this.pendingInstagramImages.delete(
                    socialConversationKey,
                  );

                  await this.socialAiService.replyToInstagramImage({
                    companyId: pendingImage.companyId,
                    instagramId: pendingImage.instagramId,
                    sessionId: pendingImage.sessionId,
                    recipientId: pendingImage.recipientId,
                    mediaUrl: pendingImage.mediaUrl,
                    caption: groupedCustomerMessage,
                    credentialsEncrypted:
                      pendingImage.credentialsEncrypted,
                    setupSource: pendingImage.setupSource,
                    apiVersion: pendingImage.apiVersion,
                  });

                  return;
                }

                await this.socialAiService.replyToInstagram({
              companyId: integration.companyId,
              instagramId,
              sessionId: savedSessionId,
              recipientId: senderId,
              credentialsEncrypted:
                integration.credentialsEncrypted,
              setupSource:
                typeof integration.config.setup_source === 'string'
                  ? integration.config.setup_source
                  : '',
              apiVersion:
                typeof integration.config.api_version === 'string'
                  ? integration.config.api_version
                  : '',
                  customerMessage:
                    groupedCustomerMessage,
                });
              },
            );
          } catch (error) {
            console.error(
              '[ChatPro][Instagram] Sofia no pudo responder:',
              error,
            );
          }
        }

        if (
          savedSessionId &&
          messageType === 'image' &&
          mediaUrl
        ) {
          try {
            const socialConversationKey =
              `instagram:${instagramId}:${senderId}`;

            const socialInboundToken =
              providerMessageId ||
              `instagram-image:${Date.now()}:${Math.random()}`;

            this.markSocialInbound(
              socialConversationKey,
              socialInboundToken,
            );

            if (imageCaption) {
              this.appendPendingSocialText(socialConversationKey, imageCaption);
            }

            this.pendingInstagramImages.set(
              socialConversationKey,
              {
                companyId: integration.companyId,
                instagramId,
                sessionId: savedSessionId,
                recipientId: senderId,
                mediaUrl,
                credentialsEncrypted:
                  integration.credentialsEncrypted,
                setupSource:
                  typeof integration.config.setup_source === 'string'
                    ? integration.config.setup_source
                    : '',
                apiVersion:
                  typeof integration.config.api_version === 'string'
                    ? integration.config.api_version
                    : '',
                receivedAt: Date.now(),
              },
            );

            this.enqueueSocialConversation(
              socialConversationKey,
              async () => {
                const canReply =
                  await this.waitForSocialQuietWindow(
                    socialConversationKey,
                    socialInboundToken,
                  );

                if (!canReply) {
                  return;
                }

                const pendingImage =
                  this.pendingInstagramImages.get(
                    socialConversationKey,
                  );

                if (!pendingImage) {
                  return;
                }

                this.pendingInstagramImages.delete(
                  socialConversationKey,
                );

                const groupedCustomerMessage =
                  this.consumePendingSocialText(
                    socialConversationKey,
                    '',
                  );

                await this.socialAiService.replyToInstagramImage({
                  companyId: pendingImage.companyId,
                  instagramId: pendingImage.instagramId,
                  sessionId: pendingImage.sessionId,
                  recipientId: pendingImage.recipientId,
                  mediaUrl: pendingImage.mediaUrl,
                  caption:
                    groupedCustomerMessage || undefined,
                  credentialsEncrypted:
                    pendingImage.credentialsEncrypted,
                  setupSource: pendingImage.setupSource,
                  apiVersion: pendingImage.apiVersion,
                });
              },
            );
          } catch (error) {
            console.error(
              '[ChatPro][Instagram] no se pudo procesar imagen con IA:',
              error,
            );
          }
        }
      }
    }
  }


  private async saveIncomingInstagramMessage(input: {
    companyId: string;
    instagramId: string;
    senderId: string;
    providerMessageId: string | null;
    message: string;
    messageType: string;
    mediaUrl: string | null;
    credentialsEncrypted: string | null;
    setupSource?: string;
    apiVersion?: string;
  }) {
    const client =
      this.supabaseService.getClient();

    if (input.providerMessageId) {
      const {
        data: duplicate,
        error: duplicateError,
      } = await client
        .from('social_conversations')
        .select('id')
        .eq('company_id', input.companyId)
        .eq('channel', 'instagram')
        .eq(
          'provider_message_id',
          input.providerMessageId,
        )
        .maybeSingle();

      if (duplicateError) {
        throw new Error(
          `No se pudo validar duplicado de Instagram: ${duplicateError.message}`,
        );
      }

      if (duplicate) {
        return null;
      }
    }

    const now =
      new Date().toISOString();

    const {
      data: existingSession,
      error: existingSessionError,
    } = await client
      .from('social_conversation_sessions')
      .select(
        'id, inbound_message_count, display_name, username, profile_picture_url, attention_status',
      )
      .eq('company_id', input.companyId)
      .eq('channel', 'instagram')
      .eq(
        'external_customer_id',
        input.senderId,
      )
      .maybeSingle();

    if (existingSessionError) {
      throw new Error(
        `No se pudo consultar sesión Instagram: ${existingSessionError.message}`,
      );
    }

    const currentDisplayName =
      this.text(existingSession?.display_name);

    const currentUsername =
      this.text(existingSession?.username);

    const currentProfilePictureUrl =
      this.text(
        existingSession?.profile_picture_url,
      );

    const needsProfile =
      !currentDisplayName ||
      !currentUsername ||
      !currentProfilePictureUrl;

    const profile =
      needsProfile
        ? await this.getInstagramProfile(
            input.senderId,
            input.credentialsEncrypted,
            input.setupSource,
            input.apiVersion,
          )
        : {
            displayName: currentDisplayName,
            username: currentUsername,
            profilePictureUrl:
              currentProfilePictureUrl,
          };

    const resolvedDisplayName =
      profile.displayName ||
      currentDisplayName;

    const resolvedUsername =
      profile.username ||
      currentUsername;

    const resolvedProfilePictureUrl =
      profile.profilePictureUrl ||
      currentProfilePictureUrl;

    let sessionId: string;
    let inboundMessageCount: number;
    let recoveredConcurrentSession = false;

    if (existingSession) {
      sessionId =
        String(existingSession.id);

      inboundMessageCount =
        Math.max(
          0,
          Number(
            existingSession.inbound_message_count,
          ) || 0,
        ) + 1;

      const currentAttentionStatus =
        typeof existingSession.attention_status ===
        'string'
          ? existingSession.attention_status
          : 'ai';

      const nextAttentionStatus =
        currentAttentionStatus === 'closed'
          ? 'ai'
          : currentAttentionStatus;

      const { error: updateError } =
        await client
          .from(
            'social_conversation_sessions',
          )
          .update({
            display_name:
              resolvedDisplayName || undefined,
            username:
              resolvedUsername || undefined,
            profile_picture_url:
              resolvedProfilePictureUrl || undefined,
            inbound_message_count:
              inboundMessageCount,
            attention_status:
              nextAttentionStatus,
            closed_at:
              currentAttentionStatus === 'closed'
                ? null
                : undefined,
            last_message_at: now,
            updated_at: now,
          })
          .eq('id', sessionId);

      if (updateError) {
        throw new Error(
          `No se pudo actualizar sesión Instagram: ${updateError.message}`,
        );
      }
    } else {
      inboundMessageCount = 1;

      const {
        data: createdSession,
        error: createError,
      } = await client
        .from(
          'social_conversation_sessions',
        )
        .insert({
          company_id: input.companyId,
          channel: 'instagram',
          external_customer_id:
            input.senderId,
          display_name:
            resolvedDisplayName || null,
          username:
            resolvedUsername || null,
          profile_picture_url:
            resolvedProfilePictureUrl || null,
          inbound_message_count: 1,
          attention_status: 'ai',
          pending_count: 1,
          pending_since: now,
          last_message_at: now,
          updated_at: now,
        })
        .select('id')
        .single();

      if (createError?.code === '23505') {
        // Meta may deliver simultaneous webhook requests for the same
        // customer. A competing request created this session first.
        // Reuse it rather than dropping the incoming message.
        const { data: concurrent, error: lookupError } = await client
          .from('social_conversation_sessions')
          .select('id, inbound_message_count')
          .eq('company_id', input.companyId)
          .eq('channel', 'instagram')
          .eq('external_customer_id', input.senderId)
          .maybeSingle();

        if (lookupError || !concurrent) {
          throw new Error(
            `No se pudo recuperar la sesión Instagram creada simultáneamente: ${lookupError?.message || 'sin sesión'}`,
          );
        }

        sessionId = String(concurrent.id);
        recoveredConcurrentSession = true;
        inboundMessageCount =
          Math.max(0, Number(concurrent.inbound_message_count) || 0) + 1;
        const { error: updateError } = await client
          .from('social_conversation_sessions')
          .update({
            display_name: resolvedDisplayName || undefined,
            username: resolvedUsername || undefined,
            profile_picture_url: resolvedProfilePictureUrl || undefined,
            inbound_message_count: inboundMessageCount,
            last_message_at: now,
            updated_at: now,
          })
          .eq('id', sessionId)
          .eq('company_id', input.companyId);

        if (updateError) {
          throw new Error(`No se pudo actualizar sesión concurrente Instagram: ${updateError.message}`);
        }
      } else {
        if (createError || !createdSession) {
          throw new Error(
            `No se pudo crear sesión Instagram: ${createError?.message || 'sin respuesta'}`,
          );
        }
        sessionId = String(createdSession.id);
      }
    }

    const { error: messageError } =
      await client
        .from('social_conversations')
        .insert({
          company_id: input.companyId,
          session_id: sessionId,
          channel: 'instagram',
          external_customer_id:
            input.senderId,
          provider_message_id:
            input.providerMessageId,
          sender: 'customer',
          author_type: 'customer',
          message_type:
            input.messageType,
          message: input.message,
          media_url: input.mediaUrl,
          created_at: now,
        });

    if (messageError) {
      if (
        messageError.code === '23505'
      ) {
        return null;
      }

      throw new Error(
        `No se pudo guardar mensaje Instagram: ${messageError.message}`,
      );
    }

    if (existingSession || recoveredConcurrentSession) {
      const currentPending =
        await client
          .from(
            'social_conversation_sessions',
          )
          .select('pending_count')
          .eq('id', sessionId)
          .single();

      const pendingCount =
        Math.max(
          0,
          Number(
            currentPending.data?.pending_count,
          ) || 0,
        ) + 1;

      await client
        .from(
          'social_conversation_sessions',
        )
        .update({
          pending_count: pendingCount,
          pending_since:
            pendingCount === 1
              ? now
              : undefined,
          updated_at: now,
        })
        .eq('id', sessionId);
    }

    if (inboundMessageCount >= 4) {
      const { error: contactError } =
        await client
          .from('social_contacts')
          .upsert(
            {
              company_id:
                input.companyId,
              channel: 'instagram',
              external_customer_id:
                input.senderId,
              display_name:
                resolvedDisplayName || null,
              username:
                resolvedUsername || null,
              profile_picture_url:
                resolvedProfilePictureUrl || null,
              inbound_message_count:
                inboundMessageCount,
              last_activity_at: now,
              updated_at: now,
            },
            {
              onConflict:
                'company_id,channel,external_customer_id',
            },
          );

      if (contactError) {
        throw new Error(
          `No se pudo guardar cliente Instagram: ${contactError.message}`,
        );
      }
    }

    console.log(
      `[ChatPro][Instagram] mensaje guardado company=${input.companyId} sender=${input.senderId} count=${inboundMessageCount}`,
    );

    return sessionId;
  }

  private async getInstagramProfile(
    senderId: string,
    credentialsEncrypted: string | null,
    setupSource = '',
    apiVersion = '',
  ): Promise<{
    displayName: string;
    username: string;
    profilePictureUrl: string;
  }> {
    const empty = {
      displayName: '',
      username: '',
      profilePictureUrl: '',
    };

    if (!credentialsEncrypted) {
      return empty;
    }

    try {
      const credentials =
        this.credentialsService.decrypt(
          credentialsEncrypted,
        );

      const accessToken =
        this.text(
          credentials.access_token,
        );

      if (!accessToken) {
        return empty;
      }

      const directInstagram =
        setupSource.trim() ===
        'instagram_login';

      const version =
        apiVersion.trim() ||
        (
          directInstagram
            ? process.env
                .META_INSTAGRAM_GRAPH_VERSION
                ?.trim()
            : process.env
                .META_MESSENGER_GRAPH_VERSION
                ?.trim()
        ) ||
        'v25.0';

      const host =
        directInstagram
          ? 'graph.instagram.com'
          : 'graph.facebook.com';

      const url =
        new URL(
          `https://${host}/${version}/${encodeURIComponent(
            senderId,
          )}`,
        );

      url.searchParams.set(
        'fields',
        'name,username,profile_pic',
      );

      url.searchParams.set(
        'access_token',
        accessToken,
      );

      const response =
        await fetch(url);

      if (!response.ok) {
        console.warn(
          `[ChatPro][Instagram] perfil no disponible sender=${senderId} status=${response.status}`,
        );

        return empty;
      }

      const payload =
        this.record(
          await response.json(),
        );

      const username =
        this.text(
          payload.username,
        );

      const name =
        this.text(
          payload.name,
        );

      const profilePictureUrl =
        this.text(
          payload.profile_pic,
        );

      console.log(
        `[ChatPro][Instagram] perfil sender=${senderId} username=${username || 'n/a'} picture=${profilePictureUrl ? 'yes' : 'no'}`,
      );

      return {
        displayName:
          username
            ? `@${username}`
            : name,
        username,
        profilePictureUrl,
      };
    } catch (error) {
      console.warn(
        '[ChatPro][Instagram] No se pudo consultar perfil:',
        error,
      );

      return empty;
    }
  }


  private async saveIncomingMessengerMessage(input: {
    companyId: string;
    pageId: string;
    senderId: string;
    providerMessageId: string | null;
    message: string;
    messageType: string;
    mediaUrl: string | null;
    credentialsEncrypted: string | null;
  }) {
    const client = this.supabaseService.getClient();

    if (input.providerMessageId) {
      const { data: duplicate, error: duplicateError } =
        await client
          .from('social_conversations')
          .select('id')
          .eq('company_id', input.companyId)
          .eq('channel', 'messenger')
          .eq('provider_message_id', input.providerMessageId)
          .maybeSingle();

      if (duplicateError) {
        throw new Error(
          `No se pudo validar duplicado de Messenger: ${duplicateError.message}`,
        );
      }

      if (duplicate) {
        return null;
      }
    }

    const profile = await this.getMessengerProfile(
      input.senderId,
      input.credentialsEncrypted,
    );

    const now = new Date().toISOString();

    const { data: existingSession, error: existingSessionError } =
      await client
        .from('social_conversation_sessions')
        .select(
          'id, inbound_message_count, display_name, username, profile_picture_url, attention_status',
        )
        .eq('company_id', input.companyId)
        .eq('channel', 'messenger')
        .eq('external_customer_id', input.senderId)
        .maybeSingle();

    if (existingSessionError) {
      throw new Error(
        `No se pudo consultar sesión Messenger: ${existingSessionError.message}`,
      );
    }

    let sessionId: string;
    let inboundMessageCount: number;

    if (existingSession) {
      sessionId = String(existingSession.id);
      inboundMessageCount =
        Math.max(
          0,
          Number(existingSession.inbound_message_count) || 0,
        ) + 1;

      const currentAttentionStatus =
        typeof existingSession.attention_status === 'string'
          ? existingSession.attention_status
          : 'ai';

      const nextAttentionStatus =
        currentAttentionStatus === 'closed'
          ? 'ai'
          : currentAttentionStatus;

      const { error: updateError } = await client
        .from('social_conversation_sessions')
        .update({
          inbound_message_count: inboundMessageCount,
          display_name:
            profile.displayName ||
            existingSession.display_name ||
            null,
          username:
            profile.username ||
            existingSession.username ||
            null,
          profile_picture_url:
            profile.profilePictureUrl ||
            existingSession.profile_picture_url ||
            null,
          attention_status: nextAttentionStatus,
          closed_at:
            currentAttentionStatus === 'closed'
              ? null
              : undefined,
          last_message_at: now,
          updated_at: now,
        })
        .eq('id', sessionId);

      if (updateError) {
        throw new Error(
          `No se pudo actualizar sesión Messenger: ${updateError.message}`,
        );
      }
    } else {
      inboundMessageCount = 1;

      const { data: createdSession, error: createError } =
        await client
          .from('social_conversation_sessions')
          .insert({
            company_id: input.companyId,
            channel: 'messenger',
            external_customer_id: input.senderId,
            display_name: profile.displayName || null,
            username: profile.username || null,
            profile_picture_url:
              profile.profilePictureUrl || null,
            inbound_message_count: 1,
            attention_status: 'ai',
            pending_count: 1,
            pending_since: now,
            last_message_at: now,
            updated_at: now,
          })
          .select('id')
          .single();

      if (createError || !createdSession) {
        throw new Error(
          `No se pudo crear sesión Messenger: ${
            createError?.message || 'sin respuesta'
          }`,
        );
      }

      sessionId = String(createdSession.id);
    }

    const { error: messageError } = await client
      .from('social_conversations')
      .insert({
        company_id: input.companyId,
        session_id: sessionId,
        channel: 'messenger',
        external_customer_id: input.senderId,
        provider_message_id: input.providerMessageId,
        sender: 'customer',
        author_type: 'customer',
        message_type: input.messageType,
        message: input.message,
        media_url: input.mediaUrl,
        created_at: now,
      });

    if (messageError) {
      if (messageError.code === '23505') {
        return null;
      }

      throw new Error(
        `No se pudo guardar mensaje Messenger: ${messageError.message}`,
      );
    }

    if (existingSession) {
      const currentPending =
        await client
          .from('social_conversation_sessions')
          .select('pending_count')
          .eq('id', sessionId)
          .single();

      const pendingCount =
        Math.max(
          0,
          Number(currentPending.data?.pending_count) || 0,
        ) + 1;

      await client
        .from('social_conversation_sessions')
        .update({
          pending_count: pendingCount,
          pending_since:
            pendingCount === 1 ? now : undefined,
          updated_at: now,
        })
        .eq('id', sessionId);
    }

    if (inboundMessageCount >= 4) {
      const { error: contactError } = await client
        .from('social_contacts')
        .upsert(
          {
            company_id: input.companyId,
            channel: 'messenger',
            external_customer_id: input.senderId,
            display_name: profile.displayName || null,
            username: profile.username || null,
            profile_picture_url:
              profile.profilePictureUrl || null,
            inbound_message_count: inboundMessageCount,
            last_activity_at: now,
            updated_at: now,
          },
          {
            onConflict:
              'company_id,channel,external_customer_id',
          },
        );

      if (contactError) {
        throw new Error(
          `No se pudo guardar cliente Messenger: ${contactError.message}`,
        );
      }
    }

    console.log(
      `[ChatPro][Messenger] mensaje guardado company=${input.companyId} sender=${input.senderId} count=${inboundMessageCount}`,
    );

    return sessionId;
  }

  private async getMessengerProfile(
    senderId: string,
    credentialsEncrypted: string | null,
  ): Promise<{
    displayName: string;
    username: string;
    profilePictureUrl: string;
  }> {
    if (!credentialsEncrypted) {
      return {
        displayName: '',
        username: '',
        profilePictureUrl: '',
      };
    }

    try {
      const credentials =
        this.credentialsService.decrypt(credentialsEncrypted);

      const accessToken =
        this.text(credentials.access_token);

      if (!accessToken) {
        return {
          displayName: '',
          username: '',
          profilePictureUrl: '',
        };
      }

      const version =
        process.env.META_MESSENGER_GRAPH_VERSION?.trim() ||
        'v25.0';

      const url = new URL(
        `https://graph.facebook.com/${version}/${encodeURIComponent(
          senderId,
        )}`,
      );

      url.searchParams.set(
        'fields',
        'first_name,last_name,profile_pic',
      );

      url.searchParams.set(
        'access_token',
        accessToken,
      );

      const response = await fetch(url);

      const raw =
        await response.text();

      if (!response.ok) {
        let metaCode = '';
        let metaMessage = '';

        try {
          const parsed =
            this.record(
              JSON.parse(raw),
            );

          const metaError =
            this.record(
              parsed.error,
            );

          metaCode =
            this.text(
              metaError.code,
            );

          metaMessage =
            this.text(
              metaError.message,
            );
        } catch {
          // No registrar el cuerpo completo para evitar datos innecesarios.
        }

        console.warn(
          `[ChatPro][Messenger] Meta no permitió consultar perfil sender=${senderId} status=${response.status} code=${metaCode || 'n/a'} message=${metaMessage || 'n/a'}`,
        );

        return {
          displayName: '',
          username: '',
          profilePictureUrl: '',
        };
      }

      const payload =
        this.record(
          raw
            ? JSON.parse(raw)
            : {},
        );

      const firstName =
        this.text(payload.first_name);
      const lastName =
        this.text(payload.last_name);

      return {
        displayName:
          `${firstName} ${lastName}`.trim(),
        username: '',
        profilePictureUrl:
          this.text(payload.profile_pic),
      };
    } catch (error) {
      console.warn(
        '[ChatPro][Messenger] No se pudo consultar perfil:',
        error,
      );

      return {
        displayName: '',
        username: '',
        profilePictureUrl: '',
      };
    }
  }

  private record(value: unknown): JsonObject {
    return value &&
      typeof value === 'object' &&
      !Array.isArray(value)
      ? (value as JsonObject)
      : {};
  }

  private text(value: unknown): string {
    return typeof value === 'string'
      ? value.trim()
      : '';
  }
}
