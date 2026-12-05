import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { LogOut, Search, UserPlus, X } from 'lucide-react';
import {
  MAX_CONTAINER_SHARES,
  type ContainerDto,
  type ContainerShareDto,
  type ListScope,
  type UserDirectoryEntryDto,
} from '@nyabase/common';
import { useActionMutation } from '../../hooks/use-action-mutation.js';
import { api } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-keys.js';
import { scopedPath } from '../../lib/scoped-paths.js';
import { formatShortTime } from '../../lib/ssh-sessions.js';
import { useAuthStore } from '../../store/auth.js';
import { ConfirmDialog } from '../layout/confirm-dialog.js';
import { QueryView } from '../layout/query-view.js';
import { SectionCard } from '../layout/section-card.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';

const SEARCH_DEBOUNCE_MS = 250;

function personLabel(person: { displayName: string; username: string }) {
  return (
    <span className="min-w-0 truncate">
      <span className="font-medium">{person.displayName}</span>
      <span className="ml-1.5 text-muted-foreground">@{person.username}</span>
    </span>
  );
}

/**
 * Who else may enter the container. The owner (or a user admin with
 * `scope=all`) adds and removes people; someone it is shared with sees the
 * list and may leave.
 */
export function SharesPanel({ container, scope }: { container: ContainerDto; scope: ListScope }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const me = useAuthStore((state) => state.user);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ContainerShareDto | null>(null);
  const shared = container.viewer === 'shared';
  const sharesKey = queryKeys.containers.shares(scope, container.id);
  const query = useQuery({
    queryKey: sharesKey,
    queryFn: () => api.get<ContainerShareDto[]>(scopedPath(`/containers/${container.id}/shares`, scope)),
  });
  const leaving = removing !== null && removing.userId === me?.id;
  const remove = useActionMutation({
    mutationFn: (share: ContainerShareDto) =>
      api.delete<void>(scopedPath(`/containers/${container.id}/shares/${share.userId}`, scope)),
    successTitle: (share) => (share.userId === me?.id ? '已退出分享' : '已取消分享'),
    errorTitle: leaving ? '退出分享失败' : '取消分享失败',
    onSuccess: (_result, share) => {
      setRemoving(null);
      if (share.userId === me?.id) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.containers.userList });
        void navigate({ to: '/containers' });
        return;
      }
      void queryClient.invalidateQueries({ queryKey: sharesKey });
    },
  });
  const shares = query.data ?? [];
  const full = shares.length >= MAX_CONTAINER_SHARES;
  const owner = container.ownerDisplayName ?? container.ownerName ?? '所有者';
  // A user admin (`scope=all`) manages someone else's container: say whose.
  const yours = scope === 'all' ? '所有者' : '你';
  return (
    <SectionCard
      title="分享"
      testId="container-shares"
      description={shared
        ? `${owner} 把这个容器分享给了你：可打开控制台、用自己的 SSH 公钥登录和修复 SSH；电源、规格、存储等设置只有所有者能改。`
        : `被分享的用户以 root 进入容器（控制台，或用自己的 SSH 公钥登录），能读写容器里的全部数据，包括自动挂载到其中的${yours}的数据盘与共享存储；电源、规格、存储等设置仍只有${yours}能改。容器占用${yours}的授权。`}
      actions={shared ? (
        me ? (
          <Button
            size="sm"
            variant="outline"
            data-testid="leave-share"
            onClick={() => setRemoving(shares.find((share) => share.userId === me.id) ?? {
              userId: me.id, username: me.username, displayName: me.displayName, createdBy: null, createdAt: '',
            })}
          >
            <LogOut className="h-4 w-4" />退出分享
          </Button>
        ) : null
      ) : (
        <Button
          size="sm"
          onClick={() => setAdding(true)}
          disabled={full}
          title={full ? `最多分享给 ${MAX_CONTAINER_SHARES} 人` : undefined}
          data-testid="add-share"
        >
          <UserPlus className="h-4 w-4" />添加分享
        </Button>
      )}
    >
      <QueryView query={query} resourceName="分享" loadingLabel="加载分享..." showEmpty={false}>
        {(rows) => rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">还没有分享给任何人</p>
        ) : (
          <ul className="divide-y rounded-md border" data-testid="share-list">
            {rows.map((share) => (
              <li key={share.userId} className="flex items-center gap-3 px-3 py-2 text-sm">
                {personLabel(share)}
                <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
                  {formatShortTime(share.createdAt)}
                </span>
                {shared ? null : (
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 shrink-0 text-muted-foreground"
                    aria-label={`取消分享给 ${share.displayName}`}
                    data-testid="remove-share"
                    onClick={() => setRemoving(share)}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </QueryView>
      {adding ? (
        <AddShareDialog
          container={container}
          scope={scope}
          existing={shares}
          onClose={() => setAdding(false)}
          onAdded={() => { void queryClient.invalidateQueries({ queryKey: sharesKey }); }}
        />
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        title={leaving ? '退出分享' : '取消分享'}
        description={leaving
          ? `退出后你将无法再访问 ${container.name}，已打开的控制台与 SSH 连接会断开。`
          : <>取消后 {removing ? personLabel(removing) : null} 将无法再访问 {container.name}，其公钥会从容器中移除，已打开的控制台与 SSH 连接会断开。</>}
        confirmLabel={leaving ? '退出' : '取消分享'}
        cancelLabel="返回"
        pendingLabel="处理中…"
        pending={remove.isPending}
        onConfirm={() => { if (removing) remove.mutate(removing); }}
        onOpenChange={(open) => { if (!open) setRemoving(null); }}
      />
    </SectionCard>
  );
}

/** Search by username or display name (fuzzy, server-side) and add one person at a time. */
function AddShareDialog({
  container,
  scope,
  existing,
  onClose,
  onAdded,
}: {
  container: ContainerDto;
  scope: ListScope;
  existing: readonly ContainerShareDto[];
  onClose: () => void;
  onAdded: () => void;
}) {
  const [text, setText] = useState('');
  const [needle, setNeedle] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setNeedle(text.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const results = useQuery({
    queryKey: queryKeys.userDirectory(needle),
    queryFn: () => api.get<UserDirectoryEntryDto[]>(`/user-directory?q=${encodeURIComponent(needle)}`),
    enabled: needle.length > 0,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
  const taken = new Set([container.ownerId, ...existing.map((share) => share.userId)]);
  const add = useActionMutation({
    mutationFn: (user: UserDirectoryEntryDto) =>
      api.put<ContainerShareDto>(scopedPath(`/containers/${container.id}/shares/${user.id}`, scope)),
    successTitle: (user) => `已分享给 ${user.displayName}`,
    errorTitle: '分享失败',
    onSuccess: () => {
      onAdded();
      onClose();
    },
  });
  const candidates = results.data ?? [];
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !add.isPending) onClose(); }}>
      <DialogContent data-testid="add-share-dialog">
        <DialogHeader>
          <DialogTitle>添加分享</DialogTitle>
          <DialogDescription>
            按用户名或显示名搜索平台上的用户。对方将以 root 进入容器，可读写其中的全部数据，包括挂载的数据盘与共享存储。
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            autoFocus
            className="pl-8"
            placeholder="用户名或显示名"
            value={text}
            maxLength={64}
            onChange={(event) => setText(event.target.value)}
            data-testid="share-search"
          />
        </div>
        <div className="max-h-72 min-h-24 overflow-y-auto">
          {needle.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">输入以搜索</p>
          ) : results.isLoading ? (
            <p className="py-6 text-center text-sm text-muted-foreground">搜索中…</p>
          ) : results.isError ? (
            <p className="py-6 text-center text-sm text-destructive">搜索失败</p>
          ) : candidates.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">没有匹配的用户</p>
          ) : (
            <ul className="divide-y" data-testid="share-candidates">
              {candidates.map((user) => {
                const already = taken.has(user.id);
                return (
                  <li key={user.id} className="flex items-center gap-3 py-2 text-sm">
                    {personLabel(user)}
                    <Button
                      size="sm"
                      variant={already ? 'ghost' : 'outline'}
                      className="ml-auto shrink-0"
                      disabled={already || add.isPending}
                      onClick={() => add.mutate(user)}
                    >
                      {user.id === container.ownerId ? '所有者' : already ? '已分享' : '添加'}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
