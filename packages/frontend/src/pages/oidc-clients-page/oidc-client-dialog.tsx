import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import {
  type CreateOidcClientRequest,
  type CreateOidcClientResponse,
  OIDC_MAX_AUTHORIZED_TAGS,
  OIDC_SCOPES,
  type OidcClientDto,
  OidcClientType,
  OidcScope,
  type UpdateOidcClientRequest,
  type UserTagDto,
  zCreateOidcClientRequest,
  zUpdateOidcClientRequest,
} from '@nyabase/common';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/api-error.js';
import { copyOneTimeSecret } from '../../lib/one-time-secret.js';
import { queryKeys } from '../../lib/query-keys.js';
import { toast } from '../../hooks/use-toast.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { Switch } from '../../components/ui/switch.js';
import { Textarea } from '../../components/ui/textarea.js';
import { FormField, SelectField } from '../../components/layout/form-field.js';
import { UserTagInput, useUserTagsQuery } from '../../components/tags/user-tag-input.js';

interface CatalogUser {
  id: string;
  username: string;
  displayName: string;
  status: string;
}

export const OIDC_SCOPE_LABELS: Record<OidcScope, { label: string; description: string }> = {
  [OidcScope.OpenId]: { label: 'openid', description: '基础身份标识（sub，必选）' },
  [OidcScope.Profile]: { label: 'profile', description: '用户名与显示名（preferred_username, name）' },
  [OidcScope.Email]: { label: 'email', description: '邮箱地址（email, email_verified）' },
  [OidcScope.Roles]: { label: 'roles', description: '平台角色（role, roles）' },
  [OidcScope.Groups]: { label: 'groups', description: '用户标签列表（groups）' },
  [OidcScope.OfflineAccess]: { label: 'offline_access', description: '允许签发 Refresh Token' },
};

const CLIENT_TYPE_OPTIONS: Array<[string, string]> = [
  [OidcClientType.Confidential, '机密应用（服务端，使用 Client Secret）'],
  [OidcClientType.Public, '公开应用（SPA / CLI，强制 PKCE，无密钥）'],
];

export function OneTimeClientSecretDialog({
  title,
  clientId,
  clientSecret,
  onClose,
}: {
  title: string;
  clientId: string;
  clientSecret: string;
  onClose: () => void;
}) {
  const copy = async (label: string, value: string) => {
    const ok = await copyOneTimeSecret(value);
    toast({
      title: ok ? `${label}已复制` : '复制失败',
      description: ok ? undefined : '请手动选中复制',
      variant: ok ? 'default' : 'destructive',
    });
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Client Secret 仅展示这一次，关闭后无法再次查看。</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 rounded-md border bg-muted/30 p-3">
          <div>
            <p className="text-xs text-muted-foreground">Client ID</p>
            <p className="break-all font-mono text-sm">{clientId}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Client Secret（仅此一次）</p>
            <p className="break-all font-mono text-sm">{clientSecret}</p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => { void copy('Client Secret', clientSecret); }}>
            <Copy className="h-4 w-4" />复制 Secret
          </Button>
          <Button onClick={onClose}>我已保存，关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface ClientFormState {
  name: string;
  description: string;
  clientId: string;
  clientType: OidcClientType;
  redirectUrisText: string;
  allowedScopes: OidcScope[];
  requirePkce: boolean;
  skipConsent: boolean;
  allowAllUsers: boolean;
  enabled: boolean;
  authorizedTags: string[];
  authorizedUserIds: string[];
}

function initialForm(client?: OidcClientDto): ClientFormState {
  return {
    name: client?.name ?? '',
    description: client?.description ?? '',
    clientId: client?.clientId ?? '',
    clientType: client?.clientType ?? OidcClientType.Confidential,
    redirectUrisText: client?.redirectUris.join('\n') ?? '',
    allowedScopes: client?.allowedScopes ?? [OidcScope.OpenId, OidcScope.Profile, OidcScope.Email],
    requirePkce: client?.requirePkce ?? false,
    skipConsent: client?.skipConsent ?? false,
    allowAllUsers: client?.allowAllUsers ?? false,
    enabled: client?.enabled ?? true,
    authorizedTags: client?.authorizedTags.map((tag) => tag.name) ?? [],
    authorizedUserIds: client?.authorizedUsers.map((user) => user.id) ?? [],
  };
}

export function OidcClientEditorDialog({
  client,
  onCreatedSecret,
  onClose,
}: {
  client?: OidcClientDto;
  onCreatedSecret?: (info: { clientId: string; clientSecret: string }) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const isEdit = Boolean(client);
  const tags = useUserTagsQuery(true).data ?? [];
  const catalogUsers = useQuery({
    queryKey: queryKeys.catalog.users,
    queryFn: () => api.get<CatalogUser[]>('/admin/catalog/users'),
  }).data ?? [];
  const [form, setForm] = useState<ClientFormState>(() => initialForm(client));
  const [error, setError] = useState<string | null>(null);

  const patchForm = (partial: Partial<ClientFormState>) => {
    setForm((current) => ({ ...current, ...partial }));
    setError(null);
  };

  const save = useMutation({
    mutationFn: async () => {
      const redirectUris = form.redirectUrisText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (client) {
        const parsed = zUpdateOidcClientRequest.safeParse({
          expectedRevision: client.revision,
          name: form.name.trim(),
          description: form.description.trim() || null,
          redirectUris,
          allowedScopes: form.allowedScopes,
          requirePkce: client.clientType === OidcClientType.Public ? true : form.requirePkce,
          skipConsent: form.skipConsent,
          allowAllUsers: form.allowAllUsers,
          enabled: form.enabled,
          authorizedTags: form.authorizedTags,
          authorizedUserIds: form.authorizedUserIds,
        });
        if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查应用配置');
        await api.patch<OidcClientDto>(`/admin/oidc-clients/${client.id}`, parsed.data satisfies UpdateOidcClientRequest);
        return null;
      }
      const parsed = zCreateOidcClientRequest.safeParse({
        name: form.name.trim(),
        description: form.description.trim() || null,
        clientId: form.clientId.trim() || undefined,
        clientType: form.clientType,
        redirectUris,
        allowedScopes: form.allowedScopes,
        requirePkce: form.clientType === OidcClientType.Public ? true : form.requirePkce,
        skipConsent: form.skipConsent,
        allowAllUsers: form.allowAllUsers,
        enabled: form.enabled,
        authorizedTags: form.authorizedTags,
        authorizedUserIds: form.authorizedUserIds,
      });
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查应用配置');
      return api.post<CreateOidcClientResponse>('/admin/oidc-clients', parsed.data satisfies CreateOidcClientRequest);
    },
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: queryKeys.oidc.clients });
      void qc.invalidateQueries({ queryKey: queryKeys.userTags });
      if (client) void qc.invalidateQueries({ queryKey: queryKeys.oidc.effectiveUsers(client.id) });
      toast({ title: isEdit ? 'OIDC 应用已更新' : 'OIDC 应用已创建' });
      onClose();
      if (created?.clientSecret && onCreatedSecret) {
        onCreatedSecret({ clientId: created.client.clientId, clientSecret: created.clientSecret });
      }
    },
    onError: (mutationError) => setError(errorMessage(mutationError)),
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? `编辑「${client?.name}」` : '添加 OIDC 应用'}</DialogTitle>
          <DialogDescription>
            应用默认拒绝所有人登录；可开启「允许所有活跃用户登录」，或通过「授权标签」与「授权用户」精细控制。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <OidcClientBasicFields form={form} isEdit={isEdit} onChange={patchForm} />
          <OidcClientAccessFields
            tags={tags}
            users={catalogUsers}
            allowAllUsers={form.allowAllUsers}
            authorizedTags={form.authorizedTags}
            authorizedUserIds={form.authorizedUserIds}
            onChangeAllowAllUsers={(allowAllUsers) => patchForm({ allowAllUsers })}
            onChangeTags={(authorizedTags) => patchForm({ authorizedTags })}
            onChangeUsers={(authorizedUserIds) => patchForm({ authorizedUserIds })}
          />
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending ? '保存中...' : isEdit ? '保存' : '创建'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OidcClientBasicFields({
  form,
  isEdit,
  onChange,
}: {
  form: ClientFormState;
  isEdit: boolean;
  onChange: (partial: Partial<ClientFormState>) => void;
}) {
  const toggleScope = (scope: OidcScope) => {
    if (scope === OidcScope.OpenId) return;
    const next = form.allowedScopes.includes(scope)
      ? form.allowedScopes.filter((item) => item !== scope)
      : [...form.allowedScopes, scope];
    onChange({ allowedScopes: next });
  };
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField id="oidc-name" label="应用名称">
          <Input
            id="oidc-name"
            value={form.name}
            onChange={(e) => onChange({ name: e.target.value })}
            placeholder="例如 Grafana / Gitea"
          />
        </FormField>
        <FormField
          id="oidc-client-id"
          label="Client ID"
          hint={isEdit ? '创建后不可修改' : '留空将自动生成 nyac_...'}
        >
          <Input
            id="oidc-client-id"
            value={form.clientId}
            disabled={isEdit}
            onChange={(e) => onChange({ clientId: e.target.value })}
            placeholder="可选自定义标识"
            className="font-mono"
          />
        </FormField>
      </div>
      <FormField id="oidc-desc" label="说明（可选）">
        <Input
          id="oidc-desc"
          value={form.description}
          onChange={(e) => onChange({ description: e.target.value })}
          placeholder="展示在用户授权确认页上"
        />
      </FormField>
      {!isEdit ? (
        <SelectField
          id="oidc-type"
          label="应用类型"
          value={form.clientType}
          onChange={(next) => {
            const clientType = next as OidcClientType;
            onChange({
              clientType,
              ...(clientType === OidcClientType.Public ? { requirePkce: true } : {}),
            });
          }}
          options={CLIENT_TYPE_OPTIONS}
        />
      ) : null}
      <FormField
        id="oidc-redirects"
        label="回调地址（Redirect URIs）"
        hint="每行一条完整 URL，仅精确匹配；生产环境须为 https://（本机开发允许 localhost / 127.0.0.1）"
      >
        <Textarea
          id="oidc-redirects"
          rows={3}
          className="font-mono text-xs"
          value={form.redirectUrisText}
          onChange={(e) => onChange({ redirectUrisText: e.target.value })}
          placeholder="https://app.example.org/auth/callback"
        />
      </FormField>
      <FormField id="oidc-scopes" label="允许的 Scopes">
        <div className="grid gap-1.5 rounded-md border border-border p-2.5 sm:grid-cols-2">
          {OIDC_SCOPES.map((scope) => (
            <label key={scope} className="flex items-start gap-2 rounded p-1 text-sm hover:bg-muted/40">
              <Checkbox
                checked={form.allowedScopes.includes(scope)}
                disabled={scope === OidcScope.OpenId}
                onCheckedChange={() => toggleScope(scope)}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="block font-mono text-xs font-medium">{OIDC_SCOPE_LABELS[scope].label}</span>
                <span className="block text-xs text-muted-foreground">{OIDC_SCOPE_LABELS[scope].description}</span>
              </span>
            </label>
          ))}
        </div>
      </FormField>
      <div className="grid gap-3 rounded-md border border-border p-3 sm:grid-cols-3">
        <label className="flex items-center justify-between gap-2 text-sm">
          <span>强制 PKCE (S256)</span>
          <Switch
            checked={form.clientType === OidcClientType.Public ? true : form.requirePkce}
            disabled={form.clientType === OidcClientType.Public}
            onCheckedChange={(requirePkce) => onChange({ requirePkce })}
          />
        </label>
        <label className="flex items-center justify-between gap-2 text-sm">
          <span>跳过授权确认页</span>
          <Switch checked={form.skipConsent} onCheckedChange={(skipConsent) => onChange({ skipConsent })} />
        </label>
        <label className="flex items-center justify-between gap-2 text-sm">
          <span>启用应用</span>
          <Switch checked={form.enabled} onCheckedChange={(enabled) => onChange({ enabled })} />
        </label>
      </div>
    </>
  );
}

function OidcClientAccessFields({
  tags,
  users,
  allowAllUsers,
  authorizedTags,
  authorizedUserIds,
  onChangeAllowAllUsers,
  onChangeTags,
  onChangeUsers,
}: {
  tags: UserTagDto[];
  users: CatalogUser[];
  allowAllUsers: boolean;
  authorizedTags: string[];
  authorizedUserIds: string[];
  onChangeAllowAllUsers: (next: boolean) => void;
  onChangeTags: (names: string[]) => void;
  onChangeUsers: (ids: string[]) => void;
}) {
  const [userSearch, setUserSearch] = useState('');
  const selectedUsers = new Set(authorizedUserIds);
  const filteredUsers = users.filter((u) => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return true;
    return u.username.toLowerCase().includes(q) || u.displayName.toLowerCase().includes(q);
  });
  const toggleUser = (userId: string) => {
    onChangeUsers(
      selectedUsers.has(userId)
        ? authorizedUserIds.filter((id) => id !== userId)
        : [...authorizedUserIds, userId],
    );
  };
  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/20 p-3">
        <div className="min-w-0">
          <p className="text-sm font-medium">允许所有活跃用户登录</p>
          <p className="text-xs text-muted-foreground">
            开启后，平台上所有启用状态的账号均可登录此应用，无需单独配置标签或用户授权。
          </p>
        </div>
        <Switch checked={allowAllUsers} onCheckedChange={onChangeAllowAllUsers} />
      </div>
      {allowAllUsers ? (
        <p className="rounded-md border border-info/30 bg-info/10 px-3 py-2 text-xs text-info">
          当前已对全部活跃用户开放登录（停用账号仍被拒绝）。
          {authorizedTags.length > 0 || authorizedUserIds.length > 0
            ? '下方已保留原有标签/用户配置，关闭此开关后将恢复仅按授权列表准入。'
            : ''}
        </p>
      ) : (
        <>
          <FormField
            id="oidc-auth-tags"
            label={`按标签授权（已选 ${authorizedTags.length}）`}
            hint="可直接输入新标签名回车新增；若需严格限定仅特定人员可登录，请仅用下方「按用户授权」"
          >
            <UserTagInput
              suggestions={tags}
              value={authorizedTags}
              onChange={onChangeTags}
              maxTags={OIDC_MAX_AUTHORIZED_TAGS}
            />
          </FormField>
          <FormField id="oidc-auth-users" label={`按用户直接授权（已选 ${authorizedUserIds.length}）`}>
            <div className="space-y-2">
              <Input
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="搜索用户名或显示名..."
                className="h-8 text-xs"
              />
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border p-2">
                {filteredUsers.length === 0 ? (
                  <p className="py-2 text-center text-xs text-muted-foreground">没有匹配的用户</p>
                ) : filteredUsers.map((u) => (
                  <label
                    key={u.id}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-sm hover:bg-muted/50"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Checkbox checked={selectedUsers.has(u.id)} onCheckedChange={() => toggleUser(u.id)} />
                      <span className="truncate font-medium">{u.displayName}</span>
                      <span className="truncate font-mono text-xs text-muted-foreground">@{u.username}</span>
                    </span>
                    {u.status !== 'active' ? <span className="text-xs text-muted-foreground">已停用</span> : null}
                  </label>
                ))}
              </div>
            </div>
          </FormField>
        </>
      )}
    </div>
  );
}
