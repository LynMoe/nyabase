import { Module } from '@nestjs/common';
import { ContainersModule } from '../containers/containers.module.js';
import { ProxySnapshotNotifierModule } from '../proxy-snapshots/proxy-snapshot-notifier.module.js';
import { ContainerSharesController } from './container-shares.controller.js';
import { ContainerSharesRepository } from './container-shares.repository.js';
import { ContainerSharesService } from './container-shares.service.js';

/**
 * Who a container is shared with. What a share allows is the containers
 * module's (`assertCanAccess`, the SSH key sync, the console bridge); this
 * module only keeps the list and sets those in motion when it changes.
 */
@Module({
  imports: [ContainersModule, ProxySnapshotNotifierModule],
  providers: [ContainerSharesRepository, ContainerSharesService],
  controllers: [ContainerSharesController],
})
export class ContainerSharesModule {}
