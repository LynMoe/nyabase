import { Module } from '@nestjs/common';
import { AccessModule } from './access/access.module.js';
import { AuditModule } from './audit/audit.module.js';
import { ContainerScriptsModule } from './container-scripts/container-scripts.module.js';
import { ContainersModule } from './containers/containers.module.js';
import { ContainerSharesModule } from './container-shares/container-shares.module.js';
import { FirewallModule } from './firewall/firewall.module.js';
import { GpuModule } from './gpu/gpu.module.js';
import { GrantsModule } from './grants/grants.module.js';
import { HealthController } from './health/health.controller.js';
import { RuntimeLifecycleService } from './health/runtime-lifecycle.service.js';
import { HttpProxyModule } from './http-proxy/http-proxy.module.js';
import { IamModule } from './iam/iam.module.js';
import { ImagesModule } from './images/images.module.js';
import { InspectionModule } from './inspection/inspection.module.js';
import { IpPoolsModule } from './ip-pools/ip-pools.module.js';
import { MetricsModule } from './metrics/metrics.module.js';
import { OidcModule } from './oidc/oidc.module.js';
import { PlatformModule } from './platform/platform.module.js';
import { ReconcileModule } from './reconcile/reconcile.module.js';
import { ServersModule } from './servers/servers.module.js';
import { SharedBackendsModule } from './shared-backends/shared-backends.module.js';
import { SshModule } from './ssh/ssh.module.js';
import { StoragePoolsModule } from './storage-pools/storage-pools.module.js';
import { SystemSettingsModule } from './system-settings/system-settings.module.js';
import { UsersModule } from './users/users.module.js';
import { VolumesModule } from './volumes/volumes.module.js';

@Module({
  imports: [
    PlatformModule,
    IamModule,
    ReconcileModule,
    MetricsModule,
    AccessModule,
    AuditModule,
    ContainersModule,
    ContainerSharesModule,
    ContainerScriptsModule,
    FirewallModule,
    GpuModule,
    GrantsModule,
    HttpProxyModule,
    ImagesModule,
    InspectionModule,
    IpPoolsModule,
    OidcModule,
    ServersModule,
    SharedBackendsModule,
    SshModule,
    StoragePoolsModule,
    SystemSettingsModule,
    UsersModule,
    VolumesModule,
  ],
  controllers: [HealthController],
  providers: [RuntimeLifecycleService],
})
export class AppModule {}
