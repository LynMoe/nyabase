import { useQuery } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import type { OidcClientDto, OidcClientEffectiveUserDto } from '@nyabase/common';
import { api } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-keys.js';
import { Badge } from '../../components/ui/badge.js';
import { TagBadge } from '../../components/tags/tag-badge.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table.js';
import { QueryView } from '../../components/layout/query-view.js';

export function OidcEffectiveUsersDialog({
  client,
  onClose,
}: {
  client: OidcClientDto;
  onClose: () => void;
}) {
  const effectiveQuery = useQuery({
    queryKey: queryKeys.oidc.effectiveUsers(client.id),
    queryFn: () => api.get<OidcClientEffectiveUserDto[]>(`/admin/oidc-clients/${client.id}/effective-users`),
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Users className="h-4 w-4" />
            可登录「{client.name}」的生效用户
          </DialogTitle>
          <DialogDescription>
            {!client.enabled
              ? '该应用当前已停用，启用前任何人都无法登录。'
              : client.allowAllUsers
                ? '该应用已开启「允许所有活跃用户登录」，当前所有启用状态的平台用户均可登录。'
                : '以下为当前通过直接授权或标签授权获得登录权限的活跃用户（实时去重）。'}
          </DialogDescription>
        </DialogHeader>
        <QueryView
          query={effectiveQuery}
          resourceName="生效用户"
          loadingLabel="加载生效用户..."
        >
          {(users) => users.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              当前没有任何活跃用户可登录此应用。
            </p>
          ) : (
            <div className="max-h-96 overflow-y-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>用户</TableHead>
                    <TableHead>邮箱</TableHead>
                    <TableHead>授权来源</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {users.map((user) => (
                    <TableRow key={user.id}>
                      <TableCell>
                        <p className="font-medium">{user.displayName}</p>
                        <p className="font-mono text-xs text-muted-foreground">@{user.username}</p>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{user.email ?? '—'}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {user.viaAllUsers ? (
                            <Badge variant="info" className="text-xs font-normal">全部用户</Badge>
                          ) : null}
                          {user.direct ? (
                            <Badge variant="outline" className="text-xs font-normal">直接授权</Badge>
                          ) : null}
                          {user.viaTags.map((tag) => (
                            <TagBadge key={tag.id} name={tag.name} prefix="标签: " className="px-1.5 py-0" />
                          ))}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </QueryView>
      </DialogContent>
    </Dialog>
  );
}
