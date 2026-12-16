import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UseFilters,
} from '@nestjs/common';
import {
  zOidcAuthorizeDecisionRequest,
  zOidcAuthorizeParams,
} from '@nyabase/common';
import { CurrentActor, CurrentUser, Public, RefuseImpersonation } from '../iam/decorators.js';
import type { Actor } from '../iam/actor.js';
import type { AuthUser } from '../iam/auth-persistence.js';
import type { RequestAuthContext } from '../iam/guards.js';
import { OidcProtocolExceptionFilter } from './oidc-errors.js';
import { OidcProviderService } from './oidc-provider.service.js';

const AUTHORIZE_FORWARD_KEYS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'nonce',
  'code_challenge',
  'code_challenge_method',
  'prompt',
  'max_age',
] as const;

interface HttpRequestLike {
  headers: Record<string, string | string[] | undefined>;
  authContext?: RequestAuthContext;
}

interface RedirectResponseLike {
  redirect(status: number, url: string): void;
}

@Controller('oidc')
@UseFilters(OidcProtocolExceptionFilter)
export class OidcProtocolController {
  constructor(private readonly oidc: OidcProviderService) {}

  /**
   * OIDC Core §3.1.2.1 requires accepting POST `application/x-www-form-urlencoded`
   * on the authorization endpoint. Excluded from the `/api` global prefix in
   * `main.ts` so `POST /oidc/authorize` redirects to the SPA `GET /oidc/authorize`.
   */
  @Public()
  @Post('authorize')
  authorizePost(@Body() body: unknown, @Res() response: RedirectResponseLike) {
    const query = new URLSearchParams();
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const record = body as Record<string, unknown>;
      for (const key of AUTHORIZE_FORWARD_KEYS) {
        const value = record[key];
        if (typeof value === 'string' && value.length <= 2_048) {
          query.set(key, value);
        }
      }
    }
    const qs = query.toString();
    response.redirect(303, qs ? `/oidc/authorize?${qs}` : '/oidc/authorize');
  }

  @Public()
  @Get('jwks')
  @Header('Cache-Control', 'public, max-age=300')
  jwks() {
    return this.oidc.jwks();
  }

  @Public()
  @Post('token')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  token(@Req() request: HttpRequestLike, @Body() body: unknown) {
    return this.oidc.exchangeToken(request.headers, body);
  }

  @Public()
  @Get('userinfo')
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  userInfoGet(@Req() request: HttpRequestLike) {
    return this.oidc.userInfo(extractBearer(request.headers.authorization));
  }

  @Public()
  @Post('userinfo')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  userInfoPost(@Req() request: HttpRequestLike, @Body() body: unknown) {
    const fromHeader = extractBearer(request.headers.authorization);
    const fromBody = body && typeof body === 'object' && !Array.isArray(body)
      && typeof (body as Record<string, unknown>).access_token === 'string'
      ? String((body as Record<string, unknown>).access_token).trim() || null
      : null;
    return this.oidc.userInfo(fromHeader ?? fromBody);
  }

  @Public()
  @Post('revoke')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async revoke(@Req() request: HttpRequestLike, @Body() body: unknown) {
    await this.oidc.revokeToken(request.headers, body);
    return {};
  }

  @Public()
  @Post('authorize/preflight')
  @HttpCode(200)
  preflight(@Body() body: unknown) {
    return this.oidc.preflightAnonymous(zOidcAuthorizeParams.parse(body));
  }

  @Post('authorize/prepare')
  @RefuseImpersonation()
  @HttpCode(200)
  prepare(
    @CurrentUser() user: AuthUser,
    @Req() request: HttpRequestLike,
    @Body() body: unknown,
  ) {
    return this.oidc.prepareAuthorization(
      user,
      request.authContext?.sessionId,
      zOidcAuthorizeParams.parse(body),
    );
  }

  @Post('authorize/decision')
  @RefuseImpersonation()
  @HttpCode(200)
  decision(
    @CurrentUser() user: AuthUser,
    @Req() request: HttpRequestLike,
    @Body() body: unknown,
  ) {
    return this.oidc.decideAuthorization(
      user,
      request.authContext?.sessionId,
      zOidcAuthorizeDecisionRequest.parse(body),
    );
  }

  @Get('grants')
  @RefuseImpersonation()
  listGrants(@CurrentActor() actor: Actor) {
    return this.oidc.listUserGrants(actor);
  }

  @Delete('grants/:id')
  @RefuseImpersonation()
  @HttpCode(200)
  revokeGrant(@CurrentActor() actor: Actor, @Param('id') clientId: string) {
    return this.oidc.revokeUserGrant(actor, clientId);
  }
}

function extractBearer(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1]! : null;
}
