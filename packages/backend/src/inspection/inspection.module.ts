import { Module } from '@nestjs/common';
import { ProxySnapshotNotifierModule } from '../proxy-snapshots/proxy-snapshot-notifier.module.js';
import { InspectionGatewayController } from './inspection-gateway.controller.js';
import { InspectionInventoryService } from './inspection-inventory.service.js';
import { InspectorGateway } from './inspector-gateway.js';

/**
 * Backend side of the container inspector (P0, shadow mode): the control link
 * the inspector dials in on, the inventory it is sent and the admin gateway.
 * No other module imports this one.
 */
@Module({
  imports: [ProxySnapshotNotifierModule],
  providers: [InspectionInventoryService, InspectorGateway],
  controllers: [InspectionGatewayController],
  exports: [InspectorGateway],
})
export class InspectionModule {}
