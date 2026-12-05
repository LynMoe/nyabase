import { Controller, Delete, Get, Param, Put, Query } from '@nestjs/common';
import { zListScope, type ContainerShareDto } from '@nyabase/common';
import type { Actor } from '../iam/actor.js';
import { CurrentActor } from '../iam/decorators.js';
import { ContainerSharesService } from './container-shares.service.js';

/**
 * Who a container is shared with. The owner manages the list (a user admin
 * with `?scope=all`); a user it is shared with may read it and remove
 * themselves. Authorization is `ContainerSharesService`'s.
 */
@Controller('containers/:containerId/shares')
export class ContainerSharesController {
  constructor(private readonly shares: ContainerSharesService) {}

  @Get()
  list(
    @Param('containerId') containerId: string,
    @CurrentActor() actor: Actor,
    @Query('scope') scope?: string,
  ): Promise<ContainerShareDto[]> {
    return this.shares.list(actor, containerId, zListScope.parse(scope));
  }

  @Put(':userId')
  share(
    @Param('containerId') containerId: string,
    @Param('userId') userId: string,
    @CurrentActor() actor: Actor,
    @Query('scope') scope?: string,
  ): Promise<ContainerShareDto> {
    return this.shares.share(actor, containerId, userId, zListScope.parse(scope));
  }

  @Delete(':userId')
  unshare(
    @Param('containerId') containerId: string,
    @Param('userId') userId: string,
    @CurrentActor() actor: Actor,
    @Query('scope') scope?: string,
  ): Promise<void> {
    return this.shares.unshare(actor, containerId, userId, zListScope.parse(scope));
  }
}
