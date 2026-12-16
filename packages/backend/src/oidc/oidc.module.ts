import { Module } from '@nestjs/common';
import { AdminOidcClientsController } from './admin-oidc-clients.controller.js';
import { OidcClientsRepository } from './oidc-clients.repository.js';
import { OidcClientsService } from './oidc-clients.service.js';
import { OidcKeysService } from './oidc-keys.service.js';
import { OidcProtocolController } from './oidc-protocol.controller.js';
import { OidcProviderService } from './oidc-provider.service.js';
import { OidcTokensRepository } from './oidc-tokens.repository.js';
import { OidcWellKnownController } from './oidc-well-known.controller.js';

@Module({
  providers: [
    OidcKeysService,
    OidcClientsRepository,
    OidcClientsService,
    OidcTokensRepository,
    OidcProviderService,
  ],
  controllers: [
    OidcWellKnownController,
    OidcProtocolController,
    AdminOidcClientsController,
  ],
})
export class OidcModule {}
