import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InspectionFindingDto, InspectionPage } from '@nyabase/common';

function finding(id: string, name: string): InspectionFindingDto {
  return {
    id,
    workload: { workloadId: `nyabase:${id}`, containerId: id, name, serverId: 's1', serverName: 'gpu-1', ownerId: 'u1', ownerUsername: 'alice' },
    subject: { kind: 'binary', key: id, label: `tailscaled (${id})` },
    category: 'tunnel', categoryName: '隧道 / 代理', family: 'tailscale', familyName: 'Tailscale',
    grade: 'strong', allowed: false, grey: true, suggestedDisposition: 'alert',
    firstSeenAt: '2026-12-01T00:00:00Z', lastSeenAt: '2026-12-02T00:00:00Z', active: true, evidenceCount: 2,
  };
}
const pages: Record<string, InspectionPage<InspectionFindingDto>> = {
  first: { items: [finding('f1', 'alice-gpu-1')], nextCursor: 'c2' },
  c2: { items: [finding('f2', 'bob-gpu-1')], nextCursor: null },
};
const get = vi.fn(async (path: string): Promise<unknown> => {
  if (path.includes('/knowledge-base')) return { version: 'k', categories: [], families: [], signatureCount: 0, endpointCount: 0 };
  const cursor = new URL(path, 'http://x').searchParams.get('cursor');
  return pages[cursor ?? 'first'];
});
vi.mock('../../lib/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api.js')>()),
  api: { get },
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children: ReactNode }) => {
    let path = to;
    for (const [key, value] of Object.entries(params ?? {})) path = path.replace(`$${key}`, value);
    return <a href={path} {...rest}>{children}</a>;
  },
}));

const { FindingsList } = await import('./findings-list.js');

function renderList() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><FindingsList /></QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  get.mockClear();
});

describe('FindingsList', () => {
  it('asks for active findings, shows the suggestion and markers, and appends the next page on 加载更多', async () => {
    renderList();
    expect(await screen.findByText('alice-gpu-1')).toBeTruthy();
    const firstCall = get.mock.calls.map(([path]) => path).find((path) => path.includes('/findings'))!;
    expect(firstCall).toContain('active=true');
    expect(firstCall).toContain('allowed=false');
    expect(firstCall).toContain('limit=50');
    expect(firstCall).not.toContain('cursor=');
    expect(screen.getByText('建议：告警')).toBeTruthy();
    expect(screen.getByText('灰色')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'tailscaled (f1)' }).getAttribute('href')).toBe('/inspection/findings/f1');
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    expect(await screen.findByText('bob-gpu-1')).toBeTruthy();
    expect(screen.getByText('alice-gpu-1')).toBeTruthy();
    expect(screen.getAllByTestId('finding-row')).toHaveLength(2);
    expect(get.mock.calls.some(([path]) => path.includes('cursor=c2'))).toBe(true);
    await waitFor(() => expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull());
  });

  it('drops the allowed filter when 含允许类别 is on', async () => {
    renderList();
    expect(await screen.findByText('alice-gpu-1')).toBeTruthy();
    get.mockClear();
    fireEvent.click(screen.getByRole('switch', { name: '含允许类别' }));
    await waitFor(() => expect(get.mock.calls.some(([path]) => path.includes('/findings'))).toBe(true));
    const call = get.mock.calls.map(([path]) => path).find((path) => path.includes('/findings'))!;
    expect(call).toContain('active=true');
    expect(call).not.toContain('allowed=');
  });
});
