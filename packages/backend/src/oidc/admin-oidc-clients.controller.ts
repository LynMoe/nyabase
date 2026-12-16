import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  Role,
  zCreateOidcClientRequest,
  zRotateOidcClientSecretRequest,
  zUpdateOidcClientRequest,
} from '@nyabase/common';
import { CurrentActor, RequireRole } from '../iam/decorators.js';
import type { Actor } from '../iam/actor.js';
import { OidcClientsService } from './oidc-clients.service.js';
import { OidcKeysService } from './oidc-keys.service.js';
import { OidcProviderService } from './oidc-provider.service.js';

@Controller('admin/oidc-clients')
@RequireRole(Role.Admin)
export class AdminOidcClientsController {
  constructor(
    private readonly clients: OidcClientsService,
    private readonly keys: OidcKeysService,
    private readonly provider: OidcProviderService,
  ) {}

  @Get('status')
  status() {
    return this.provider.status();
  }

  @Post('signing-keys/rotate')
  @HttpCode(200)
  rotateSigningKey(@CurrentActor() actor: Actor) {
    return this.keys.rotate(actor);
  }

  @Get()
  list() {
    return this.clients.list();
  }

  @Post()
  create(@Body() body: unknown, @CurrentActor() actor: Actor) {
    return this.clients.create(actor, zCreateOidcClientRequest.parse(body));
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.clients.get(id);
  }

  @Get(':id/effective-users')
  effectiveUsers(@Param('id') id: string) {
    return this.clients.effectiveUsers(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: unknown, @CurrentActor() actor: Actor) {
    return this.clients.update(actor, id, zUpdateOidcClientRequest.parse(body));
  }

  @Post(':id/rotate-secret')
  @HttpCode(200)
  rotateSecret(@Param('id') id: string, @Body() body: unknown, @CurrentActor() actor: Actor) {
    return this.clients.rotateSecret(actor, id, zRotateOidcClientSecretRequest.parse(body));
  }

  @Delete(':id')
  @HttpCode(200)
  delete(@Param('id') id: string, @CurrentActor() actor: Actor) {
    return this.clients.delete(actor, id);
  }
}
