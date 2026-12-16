import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { Role, type ContainerDto, type UserDto } from '@nyabase/common';
import { api } from '../lib/api.js';
import { Button } from '../components/ui/button.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { EmptyState } from '../components/layout/empty-state.js';
import { Page, PageHeader } from '../components/layout/page-header.js';
import { QueryView } from '../components/layout/query-view.js';
import { SectionCard } from '../components/layout/section-card.js';
import { ListSearch, matchesSearch } from '../components/layout/list-search.js';
import { userDeleting } from '../lib/in-progress.js';
import { queryKeys } from '../lib/query-keys.js';
import { useHasRole } from '../lib/use-role.js';
import { isPermanentQueryError, refetchWhileInProgress } from '../lib/query-lifecycle.js';
import { CreateUserDialog } from './users-page/create-user-dialog.js';
import { UsersTable } from './users-page/users-table.js';
import { UserTagsPanel, useUserTagsQuery } from './users-page/user-tags-panel.js';
import { useAllServerGrants, useGrantServers } from '../components/grants/use-grant-panel-data.js';

export default function UsersPage() {
  const canManageUsers = useHasRole(Role.UserAdmin);
  const [createOpen, setCreateOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const tags = useUserTagsQuery(canManageUsers).data ?? [];
  const usersQuery = useQuery({
    queryKey: queryKeys.users.admin,
    queryFn: () => api.get<UserDto[]>('/users'),
    retry: (count, error) => !isPermanentQueryError(error) && count < 1,
    refetchInterval: (query) => refetchWhileInProgress(query.state, {
      steadyIntervalMs: false,
      isSettled: (users) => users.every((user) => !userDeleting(user.status)),
    }),
  });
  const grants = useAllServerGrants(canManageUsers).data ?? [];
  const servers = useGrantServers().data ?? [];
  // Shared with the containers admin page: a granted server turns green where its user has a container.
  const containers = useQuery({
    queryKey: queryKeys.containers.adminList,
    queryFn: () => api.get<ContainerDto[]>('/containers?scope=all'),
    enabled: canManageUsers,
  }).data;
  return (
    <Page testId="users-management">
      <PageHeader
        title="用户"
        description={
          usersQuery.data && usersQuery.data.length > 0
            ? `${usersQuery.data.length} 个用户`
            : undefined
        }
        actions={
          canManageUsers ? (
            <Button onClick={() => setCreateOpen(true)}><Plus className="h-4 w-4" />新建用户</Button>
          ) : undefined
        }
      />
      <Tabs defaultValue="users" className="space-y-4">
        <TabsList>
          <TabsTrigger value="users">用户</TabsTrigger>
          <TabsTrigger value="tags">标签{tags.length > 0 ? ` (${tags.length})` : ''}</TabsTrigger>
        </TabsList>
        <TabsContent value="users">
          <QueryView
            query={usersQuery}
            resourceName="用户"
            loadingLabel="加载用户..."
            showEmpty={usersQuery.data?.length === 0}
            empty={
              <EmptyState
                title="暂无用户。"
                action={
                  canManageUsers ? (
                    <Button onClick={() => setCreateOpen(true)}><Plus className="h-4 w-4" />新建用户</Button>
                  ) : undefined
                }
              />
            }
          >
            {(users) => {
              const visibleUsers = users.filter((user) => {
                if (tagFilter !== 'all' && !(user.tags ?? []).some((tag) => tag.id === tagFilter)) {
                  return false;
                }
                return matchesSearch(query, [
                  user.username,
                  user.displayName,
                  user.email ?? '',
                  user.note ?? '',
                  ...(user.tags ?? []).map((tag) => tag.name),
                ]);
              });
              return (
                <SectionCard
                  flush
                  toolbar={(
                    <div className="flex flex-wrap items-center gap-2">
                      <ListSearch value={query} onChange={setQuery} placeholder="搜索用户名、显示名、邮箱、标签、备注" />
                      {tags.length > 0 ? (
                        <Select value={tagFilter} onValueChange={setTagFilter}>
                          <SelectTrigger className="h-8 w-44">
                            <SelectValue placeholder="按标签筛选" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="all">全部标签</SelectItem>
                            {tags.map((tag) => (
                              <SelectItem key={tag.id} value={tag.id}>{tag.name}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : null}
                    </div>
                  )}
                >
                  <UsersTable users={visibleUsers} grants={grants} servers={servers} containers={containers} />
                </SectionCard>
              );
            }}
          </QueryView>
        </TabsContent>
        <TabsContent value="tags">
          <UserTagsPanel />
        </TabsContent>
      </Tabs>
      {canManageUsers && <CreateUserDialog open={createOpen} onOpenChange={setCreateOpen} />}
    </Page>
  );
}
