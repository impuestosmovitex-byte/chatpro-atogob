import {StagingMercadoPagoWebhookController} from './staging-mercadopago-webhook.controller';
import { Controller, Get, Module } from '@nestjs/common';
import { AccessAuthService } from './access-auth.service';
import { ManualContractAccessService } from './manual-contract-access.service';
import { AccessCapabilitiesController } from './access-capabilities.controller';
import { StatisticsController } from './statistics.controller';
import { AccessController } from './access.controller';
import { NativeCommerceController } from './native-commerce.controller';
import { PlatformAdminController } from './platform-admin.controller';
import { StagingDemoRequestsController } from './staging-demo-requests.controller';
import { SupabaseService } from './supabase.service';
import { StagingInboxController } from './staging-inbox.controller';
import { StagingClientsReadonlyController } from './staging-clients-readonly.controller';
import { StagingIntegrationsController } from './staging-integrations.controller';
import { StagingWhatsappCoexistencePilotController } from './staging-whatsapp-coexistence-pilot.controller';
import { StagingWhatsappCoexistenceOAuthHandshakeService } from './staging-whatsapp-coexistence-oauth-handshake.service';
import { StagingWhatsappCoexistenceMetaCodeExchangeService } from './staging-whatsapp-coexistence-meta-code-exchange.service';
import { StagingWhatsappCoexistenceMetaTokenReviewService } from './staging-whatsapp-coexistence-meta-token-review.service';
import { StagingWhatsappCoexistenceMetaGraphService } from './staging-whatsapp-coexistence-meta-graph.service';
import { StagingWhatsappCoexistenceBusinessOwnerService } from './staging-whatsapp-coexistence-business-owner.service';
import { StagingWhatsappCoexistenceTenantVerificationService } from './staging-whatsapp-coexistence-tenant-verification.service';
import { StagingWhatsappCoexistenceVerifiedBindingService } from './staging-whatsapp-coexistence-verified-binding.service';
import { IntegrationCredentialsService } from './integration-credentials.service';
import { StagingWhatsappWebhookController } from './staging-whatsapp-webhook.controller';
import { StagingInstagramWebhookController } from './staging-instagram-webhook.controller';
import { UsersController } from './users.controller';
import { CompanySettingsController } from './company-settings.controller';
import { ConversationMemoryService } from './conversation-memory.service';
import { PushNotificationService } from './push-notification.service';
import { ConversationEventsService } from './conversation-events.service';
import { RolesController } from './roles.controller';
import { QuickRepliesController } from './quick-replies.controller';
import { StagingMyPlanController } from './staging-my-plan.controller';
import { StagingSubscriptionAdminController } from './staging-subscription-admin.controller';
import { StagingSalesAssistantController, StagingSalesAssistantService } from './staging-sales-assistant.controller';

@Controller()
class StagingHealthController {
  @Get()
  status() {
    return { ok: true, service: 'MW1 Native Commerce Staging', environment: 'staging' };
  }
}

/**
 * Deliberately excludes all production channel integrations, webhook
 * handlers, background automations, AI/Shopify services and schedulers.
 */
@Module({
  controllers: [
    StagingHealthController,
    StagingMercadoPagoWebhookController,
    StagingInboxController,
    StagingClientsReadonlyController,
    StagingIntegrationsController,
    StagingWhatsappCoexistencePilotController,
    StagingWhatsappWebhookController,
    StagingInstagramWebhookController,
    UsersController,
    // Reuse the secured tenant role reader; staging writes are explicitly denied.
    RolesController,
    // Only the fictitious tenant may mutate quick replies in this isolated staging module.
    QuickRepliesController,
    // Reuse existing settings reader; its PUT is disabled for staging.
    CompanySettingsController,
    StagingMyPlanController,
    StagingSubscriptionAdminController,
    AccessController,
    AccessCapabilitiesController,
    StatisticsController,
    PlatformAdminController,
    StagingDemoRequestsController,
    NativeCommerceController,
    StagingSalesAssistantController,
  ],
  providers: [SupabaseService, PushNotificationService, ConversationEventsService, ConversationMemoryService,
    IntegrationCredentialsService, AccessAuthService, ManualContractAccessService, StagingSalesAssistantService,
    StagingWhatsappCoexistenceOAuthHandshakeService,
    {provide:StagingWhatsappCoexistenceMetaCodeExchangeService,
      useFactory:()=>new StagingWhatsappCoexistenceMetaCodeExchangeService()},
    {provide:StagingWhatsappCoexistenceMetaTokenReviewService,
      useFactory:()=>new StagingWhatsappCoexistenceMetaTokenReviewService()},
    {provide:StagingWhatsappCoexistenceMetaGraphService,
      useFactory:()=>new StagingWhatsappCoexistenceMetaGraphService()},
    {provide:StagingWhatsappCoexistenceBusinessOwnerService,
      useFactory:()=>new StagingWhatsappCoexistenceBusinessOwnerService()},
    StagingWhatsappCoexistenceTenantVerificationService,
    StagingWhatsappCoexistenceVerifiedBindingService],
})
export class StagingAppModule {}
