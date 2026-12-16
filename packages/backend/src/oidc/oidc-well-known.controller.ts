import { Controller, Get, Header, UseFilters } from '@nestjs/common';
import { Public } from '../iam/decorators.js';
import { OidcProtocolExceptionFilter } from './oidc-errors.js';
import { OidcProviderService } from './oidc-provider.service.js';

/**
 * Standard OpenID Connect Discovery 1.0 and RFC 8414 metadata documents.
 * Mounted outside the `/api` global prefix at `/.well-known/*`.
 */
@Controller('.well-known')
@UseFilters(OidcProtocolExceptionFilter)
export class OidcWellKnownController {
  constructor(private readonly oidc: OidcProviderService) {}

  @Public()
  @Get('openid-configuration')
  @Header('Cache-Control', 'public, max-age=300')
  openIdConfiguration() {
    return this.oidc.discoveryDocument();
  }

  @Public()
  @Get('oauth-authorization-server')
  @Header('Cache-Control', 'public, max-age=300')
  oauthAuthorizationServer() {
    return this.oidc.discoveryDocument();
  }
}
