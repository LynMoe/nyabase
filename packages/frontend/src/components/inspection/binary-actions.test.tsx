import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Role, type InspectionBinaryDto, type InspectionKbDto, type UserDto } from '@nyabase/common';

const kb: InspectionKbDto = {
  version: 'kb-1',
  categories: [
    { id: 'tunnel', name: '隧道 / 代理', allowed: false, grey: false, defaultDisposition: 'alert', description: '' },
    { id: 'mining', name: '挖矿', allowed: false, grey: false, defaultDisposition: 'stop', description: '' },
  ],
  families: [
    { id: 'tailscale', category: 'tunnel', name: 'Tailscale', aliases: [] },
    { id: 'xmrig', category: 'mining', name: 'XMRig', aliases: [] },
  ],
  signatureCount: 1,
  endpointCount: 1,
};
const get = vi.fn(async (_path: string): Promise<unknown> => kb);
const put = vi.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}));
const post = vi.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({ queued: true }));
const del = vi.fn(async (_path: string): Promise<unknown> => ({}));
vi.mock('../../lib/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api.js')>()),
  api: { get, put, post, delete: del },
}));

const { BinaryActions } = await import('./binary-actions.js');
const { VerdictFormDialog } = await import('./verdict-form-dialog.js');
const { Toaster } = await import('../ui/toaster.js');
const { ApiError } = await import('../../lib/api-error.js');
const { useAuthStore } = await import('../../store/auth.js');

const SHA = 'ab'.repeat(32);
const binary = (verdict: InspectionBinaryDto['verdict']): InspectionBinaryDto => ({
  sha256: SHA, exePaths: ['/usr/bin/x'], processCount: 1, workloadCount: 1, firstSeenAt: '2026-12-01T00:00:00Z',
  lastSeenAt: '2026-12-01T00:00:00Z', factsState: 'analyzed', extractorVersion: null, facts: null, verdict, suggestion: null,
  triage: { status: null, claim: null, profile: null, clues: [], flags: [], flaggedWorkloads: [] },
});
const human = {
  category: 'tunnel', family: 'tailscale', by: 'human', producer: 'root', explainsProcess: true, note: 'vpn', confidence: null, at: '2026-12-01T00:00:00Z',
} as const;

function signIn(role: Role) {
  useAuthStore.getState().setAuth('token', { id: 'u1', username: 'me', displayName: '我', role } as UserDto);
}
function renderWithClient(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  for (const fn of [get, put, post, del]) fn.mockClear();
  useAuthStore.getState().clearAuth();
});

describe('BinaryActions role gating', () => {
  it('shows nothing to a user admin', () => {
    signIn(Role.UserAdmin);
    renderWithClient(<BinaryActions binary={binary(human)} kb={kb} />);
    expect(screen.queryByTestId('binary-actions')).toBeNull();
    expect(screen.queryByRole('button', { name: '裁决' })).toBeNull();
  });

  it('shows all three actions to an admin, withdrawal only for a human verdict', () => {
    signIn(Role.Admin);
    const { unmount } = renderWithClient(<BinaryActions binary={binary(human)} kb={kb} />);
    expect(screen.getByRole('button', { name: '裁决' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '撤销人工裁决' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '请求模型调查' })).toBeTruthy();
    unmount();
    renderWithClient(<BinaryActions binary={binary({ ...human, by: 'image' })} kb={kb} />);
    expect(screen.queryByRole('button', { name: '撤销人工裁决' })).toBeNull();
  });

  it('queues a model investigation and withdraws a human verdict after confirming', async () => {
    signIn(Role.Admin);
    renderWithClient(<BinaryActions binary={binary(human)} kb={kb} />);
    fireEvent.click(screen.getByRole('button', { name: '请求模型调查' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(`/admin/inspection/binaries/${SHA}/investigate`));
    fireEvent.click(screen.getByRole('button', { name: '撤销人工裁决' }));
    expect(del).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '撤销裁决' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith(`/admin/inspection/binaries/${SHA}/verdict`));
  });
});

describe('BinaryActions reanalyze', () => {
  it('posts to the reanalyze endpoint and refreshes inspection queries', async () => {
    signIn(Role.Admin);
    post.mockResolvedValueOnce({ queued: true, mode: 'fetch' });
    renderWithClient(<><BinaryActions binary={binary(null)} kb={kb} /><Toaster /></>);
    fireEvent.click(screen.getByRole('button', { name: '重新分析' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(`/admin/inspection/binaries/${SHA}/reanalyze`));
    expect(await screen.findByText('已请求重新取回该程序，取回后会重新分析')).toBeTruthy();
  });

  it('reports an unavailable binary in plain words', async () => {
    signIn(Role.Admin);
    post.mockRejectedValueOnce(new ApiError(409, 'REANALYZE_UNAVAILABLE', 'x'));
    renderWithClient(<><BinaryActions binary={binary(null)} kb={kb} /><Toaster /></>);
    fireEvent.click(screen.getByRole('button', { name: '重新分析' }));
    expect(await screen.findByText('程序文件已不在，且没有在任何主机上运行，无法重新分析')).toBeTruthy();
  });

  it('is hidden from a user admin', () => {
    signIn(Role.UserAdmin);
    renderWithClient(<BinaryActions binary={binary(null)} kb={kb} />);
    expect(screen.queryByRole('button', { name: '重新分析' })).toBeNull();
  });
});

describe('VerdictFormDialog', () => {
  it('sends the verdict as the shared request body', async () => {
    renderWithClient(
      <VerdictFormDialog
        sha256={SHA}
        kb={kb}
        open
        onOpenChange={() => undefined}
        initial={{ category: 'tunnel', family: 'tailscale' }}
      />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: '此二进制决定进程行为' }));
    fireEvent.change(screen.getByLabelText('备注'), { target: { value: '  固定功能守护进程  ' } });
    fireEvent.click(screen.getByRole('button', { name: '提交裁决' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put).toHaveBeenCalledWith(`/admin/inspection/binaries/${SHA}/verdict`, {
      category: 'tunnel',
      family: 'tailscale',
      explainsProcess: true,
      note: '固定功能守护进程',
    });
  });

  it('sends no family for a benign verdict and refuses to submit without a category', async () => {
    const { unmount } = renderWithClient(
      <VerdictFormDialog sha256={SHA} kb={kb} open onOpenChange={() => undefined} initial={{ category: 'benign', family: 'xmrig' }} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '提交裁决' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledWith(expect.any(String), { category: 'benign', family: null, explainsProcess: false, note: '' });
    unmount();
    renderWithClient(<VerdictFormDialog sha256={SHA} kb={kb} open onOpenChange={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: '提交裁决' }));
    expect(await screen.findByText('请选择类别')).toBeTruthy();
    expect(put).toHaveBeenCalledTimes(1);
  });
});
