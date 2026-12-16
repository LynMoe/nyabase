import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Pencil, Plus, Trash2, Users } from 'lucide-react';
import {
  type OidcClientDto,
  OidcClientType,
  type OidcProviderStatusDto,
  type RotateOidcClientSecretResponse,
} from '@nyabase/common';
import { api } from '../lib/api.js';
import { errorMessage } from '../lib/api-error.js';
import { queryKeys } from '../lib/query-keys.js';
import { toast } from '../hooks/use-toast.js';
import { Badge } from '../components/ui/badge.js';
import { TagBadge } from '../components/tags/tag-badge.js';
import { Button } from '../components/ui/button.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table.js';
import { ConfirmDialog } from '../components/layout/confirm-dialog.js';
import { EmptyState } from '../components/layout/empty-state.js';
import { ListSearch, matchesSearch } from '../components/layout/list-search.js';
import { MoreActions } from '../components/layout/more-actions.js';
import { Page, PageHeader } from '../components/layout/page-header.js';
import { QueryView } from '../components/layout/query-view.js';
import { SectionCard } from '../components/layout/section-card.js';
import { StatusBadge } from '../components/layout/status-badge.js';
import { TechnicalId } from '../components/refs/technical-id.js';
import { OidcClientEditorDialog, OneTimeClientSecretDialog } from './oidc-clients-page/oidc-client-dialog.js';
import { OidcEffectiveUsersDialog } from './oidc-clients-page/oidc-effective-users-dialog.js';
import { OidcProviderCard } from './oidc-clients-page/oidc-provider-card.js';

export default function OidcClientsPage() {
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<OidcClientDto | null>(null);
  const [effectiveTarget, setEffectiveTarget] = useState<OidcClientDto | null>(null);
  const [rotateTarget, setRotateTarget] = useState<OidcClientDto | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<OidcClientDto | null>(null);
  const [oneTimeSecret, setOneTimeSecret] = useState<{
    title: string;
    clientId: string;
    clientSecret: string;
  } | null>(null);

  const statusQuery = useQuery({
    queryKey: queryKeys.oidc.status,
    queryFn: () => api.get<OidcProviderStatusDto>('/admin/oidc-clients/status'),
  });
  const clientsQuery = useQuery({
    queryKey: queryKeys.oidc.clients,
    queryFn: () => api.get<OidcClientDto[]>('/admin/oidc-clients'),
  });

  const rotateSecret = useMutation({
    mutationFn: (client: OidcClientDto) => api.post<RotateOidcClientSecretResponse>(
      `/admin/oidc-clients/${client.id}/rotate-secret`,
      { expectedRevision: client.revision },
    ),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: queryKeys.oidc.clients });
      setRotateTarget(null);
      setOneTimeSecret({
        title: 'Client Secret 已轮换',
        clientId: res.client.clientId,
        clientSecret: res.clientSecret,
      });
    },
    onError: (error) => toast({ title: '轮换失败', description: errorMessage(error), variant: 'destructive' }),
  });

  const deleteClient = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/oidc-clients/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.oidc.clients });
      void qc.invalidateQueries({ queryKey: queryKeys.userTags });
      toast({ title: 'OIDC 应用已删除' });
      setDeleteTarget(null);
    },
    onError: (error) => toast({ title: '删除失败', description: errorMessage(error), variant: 'destructive' }),
  });

  return (
    <Page testId="oidc-clients-page">
      <PageHeader
        title="OIDC 应用"
        description={clientsQuery.data && clientsQuery.data.length > 0
          ? `${clientsQuery.data.length} 个应用`
          : '作为 OpenID Connect 身份提供者向外接入第三方应用'}
        actions={<Button onClick={() => setCreateOpen(true)}><Plus className="h-4 w-4" />添加应用</Button>}
      />

      {statusQuery.data ? <OidcProviderCard status={statusQuery.data} /> : null}

      <QueryView
        query={clientsQuery}
        resourceName="OIDC 应用"
        loadingLabel="加载 OIDC 应用..."
        showEmpty={clientsQuery.data?.length === 0}
        empty={(
          <EmptyState
            title="暂无 OIDC 应用。"
            description="添加应用并为其配置授权标签或用户，用户即可使用 Nyabase 账号单点登录。"
            action={<Button onClick={() => setCreateOpen(true)}><Plus className="h-4 w-4" />添加应用</Button>}
          />
        )}
      >
        {(clients) => {
          const visible = clients.filter((client) => matchesSearch(search, [
            client.name,
            client.clientId,
            client.description ?? '',
            ...client.authorizedTags.map((tag) => tag.name),
          ]));
          return (
            <SectionCard
              flush
              toolbar={<ListSearch value={search} onChange={setSearch} placeholder="搜索应用名称、Client ID、授权标签" />}
            >
              <OidcClientsTable
                clients={visible}
                onEdit={setEditTarget}
                onShowEffective={setEffectiveTarget}
                onRotateSecret={setRotateTarget}
                onDelete={setDeleteTarget}
              />
            </SectionCard>
          );
        }}
      </QueryView>

      {createOpen ? (
        <OidcClientEditorDialog
          onClose={() => setCreateOpen(false)}
          onCreatedSecret={(info) => setOneTimeSecret({
            title: 'OIDC 应用已创建',
            clientId: info.clientId,
            clientSecret: info.clientSecret,
          })}
        />
      ) : null}
      {editTarget ? <OidcClientEditorDialog client={editTarget} onClose={() => setEditTarget(null)} /> : null}
      {effectiveTarget ? <OidcEffectiveUsersDialog client={effectiveTarget} onClose={() => setEffectiveTarget(null)} /> : null}
      {oneTimeSecret ? (
        <OneTimeClientSecretDialog
          title={oneTimeSecret.title}
          clientId={oneTimeSecret.clientId}
          clientSecret={oneTimeSecret.clientSecret}
          onClose={() => setOneTimeSecret(null)}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(rotateTarget)}
        title="轮换 Client Secret？"
        description={rotateTarget
          ? `将立即作废「${rotateTarget.name}」的旧密钥并生成新密钥，需同步更新下游应用配置。`
          : null}
        confirmLabel="确认轮换"
        pendingLabel="轮换中..."
        pending={rotateSecret.isPending}
        onConfirm={() => { if (rotateTarget) rotateSecret.mutate(rotateTarget); }}
        onOpenChange={(open) => { if (!open) setRotateTarget(null); }}
      />
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除 OIDC 应用？"
        description={deleteTarget
          ? `将永久删除应用「${deleteTarget.name}」及其所有授权记录与令牌，下游应用将无法再通过 Nyabase 登录。`
          : null}
        confirmLabel="删除"
        pendingLabel="删除中..."
        pending={deleteClient.isPending}
        onConfirm={() => { if (deleteTarget) deleteClient.mutate(deleteTarget.id); }}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
      />
    </Page>
  );
}

function OidcClientsTable({
  clients,
  onEdit,
  onShowEffective,
  onRotateSecret,
  onDelete,
}: {
  clients: OidcClientDto[];
  onEdit: (client: OidcClientDto) => void;
  onShowEffective: (client: OidcClientDto) => void;
  onRotateSecret: (client: OidcClientDto) => void;
  onDelete: (client: OidcClientDto) => void;
}) {
  return (
    <Table className="min-w-[820px]">
      <TableHeader>
        <TableRow>
          <TableHead>应用</TableHead>
          <TableHead>Client ID</TableHead>
          <TableHead>类型</TableHead>
          <TableHead>访问授权</TableHead>
          <TableHead>状态</TableHead>
          <TableHead className="w-24 text-right">操作</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {clients.length === 0 ? (
          <TableRow>
            <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
              没有符合条件的应用
            </TableCell>
          </TableRow>
        ) : clients.map((client) => (
          <TableRow key={client.id}>
            <TableCell>
              <p className="font-medium">{client.name}</p>
              {client.description ? (
                <p className="max-w-xs truncate text-xs text-muted-foreground">{client.description}</p>
              ) : null}
            </TableCell>
            <TableCell>
              <TechnicalId label="Client ID" value={client.clientId} kind="opaque" />
              {client.clientSecretPrefix ? (
                <p className="font-mono text-[11px] text-muted-foreground">
                  密钥前缀 {client.clientSecretPrefix}…
                </p>
              ) : null}
            </TableCell>
            <TableCell>
              <Badge variant="outline" className="font-normal">
                {client.clientType === OidcClientType.Confidential ? '机密' : '公开 (PKCE)'}
              </Badge>
            </TableCell>
            <TableCell>
              <div className="space-y-1">
                <div className="flex flex-wrap gap-1">
                  {client.allowAllUsers ? (
                    <Badge variant="info" className="text-xs font-normal">所有活跃用户</Badge>
                  ) : (
                    <>
                      {client.authorizedTags.map((tag) => (
                        <TagBadge key={tag.id} name={tag.name} className="px-1.5 py-0" />
                      ))}
                      {client.authorizedUsers.length > 0 ? (
                        <Badge variant="outline" className="text-xs font-normal">
                          +{client.authorizedUsers.length} 位指定用户
                        </Badge>
                      ) : null}
                      {client.authorizedTags.length === 0 && client.authorizedUsers.length === 0 ? (
                        <Badge variant="warning" className="text-xs font-normal">未授权任何人</Badge>
                      ) : null}
                    </>
                  )}
                </div>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
                  onClick={() => onShowEffective(client)}
                >
                  <Users className="h-3 w-3" />
                  共 {client.authorizedUserCount} 名活跃用户可登录
                </button>
              </div>
            </TableCell>
            <TableCell>
              <StatusBadge
                label={client.enabled ? '启用' : '停用'}
                pending={false}
                variant={client.enabled ? 'success' : 'secondary'}
              />
            </TableCell>
            <TableCell className="text-right">
              <div className="inline-flex items-center gap-1">
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8"
                  aria-label={`编辑应用 ${client.name}`}
                  onClick={() => onEdit(client)}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
                <MoreActions
                  actions={[
                    { label: '查看生效用户', icon: Users, onSelect: () => onShowEffective(client) },
                    ...(client.clientType === OidcClientType.Confidential ? [{
                      label: '轮换 Client Secret',
                      icon: KeyRound,
                      onSelect: () => onRotateSecret(client),
                    }] : []),
                    { label: '删除应用', icon: Trash2, destructive: true, onSelect: () => onDelete(client) },
                  ]}
                />
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
