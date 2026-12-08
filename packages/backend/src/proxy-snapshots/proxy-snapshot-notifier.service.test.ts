import { describe, expect, it, vi } from 'vitest';
import { ProxySnapshotNotifierService } from './proxy-snapshot-notifier.service.js';

describe('ProxySnapshotNotifierService', () => {
  it('fans one post-commit revocation out to HTTP and SSH and isolates listener failure', async () => {
    const service = new ProxySnapshotNotifierService();
    const http = vi.fn().mockRejectedValue(new Error('http unavailable'));
    const ssh = vi.fn().mockResolvedValue(undefined);
    service.register('http', http);
    service.register('ssh', ssh);

    await expect(service.notify('container deleted')).resolves.toBeUndefined();

    expect(http).toHaveBeenCalledWith('container deleted');
    expect(ssh).toHaveBeenCalledWith('container deleted');
  });

  it('rejects duplicate channel ownership and unregisters only the current listener', () => {
    const service = new ProxySnapshotNotifierService();
    const first = vi.fn().mockResolvedValue(undefined);
    const unregister = service.register('ssh', first);

    expect(() => service.register('ssh', vi.fn())).toThrow(/already registered/);
    unregister();
    expect(() => service.register('ssh', vi.fn())).not.toThrow();
  });

  it('invalidates only the named channels when asked to', () => {
    const service = new ProxySnapshotNotifierService();
    const ssh = vi.fn().mockResolvedValue(undefined);
    const inspection = vi.fn().mockResolvedValue(undefined);
    service.register('ssh', ssh);
    service.register('inspection', inspection);

    service.invalidate('container_created', ['inspection']);
    expect(inspection).toHaveBeenCalledWith('container_created');
    expect(ssh).not.toHaveBeenCalled();

    service.invalidate('container_renamed');
    expect(ssh).toHaveBeenCalledOnce();
    expect(inspection).toHaveBeenCalledTimes(2);
  });
});
