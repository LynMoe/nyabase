import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
} from '@nestjs/common';
import { zListScope, zUuid, Role } from '@nyabase/common';
import { CurrentActor, RequireRole } from '../iam/decorators.js';
import type { Actor } from '../iam/actor.js';
import { GpuService } from './gpu.service.js';
import { requireUserId } from '../iam/actor.js';

/** GPU of a server: enablement is admin-only; device listing is `scope`d (`?containerId=`: one container's cards). */
@Controller('servers/:serverId')
export class GpuController {
  constructor(private readonly gpu: GpuService) {}

  @Get('gpu')
  @RequireRole(Role.Admin)
  get(@Param('serverId') serverId: string) {
    return this.gpu.getServerGpu(serverId);
  }

  @Patch('gpu')
  @RequireRole(Role.Admin)
  patch(
    @Param('serverId') serverId: string,
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ) {
    return this.gpu.setEnabled(requireUserId(actor), serverId, body);
  }

  @Get('gpus')
  devices(
    @Param('serverId') serverId: string,
    @CurrentActor() actor: Actor,
    @Query('scope') scope?: string,
    @Query('containerId') containerId?: string,
  ) {
    return this.gpu.listDevices(
      actor,
      serverId,
      zListScope.parse(scope),
      containerId === undefined ? undefined : zUuid.parse(containerId),
    );
  }
}
