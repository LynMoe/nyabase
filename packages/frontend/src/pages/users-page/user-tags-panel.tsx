import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Tag, Trash2 } from 'lucide-react';
import {
  MAX_USER_TAG_DESCRIPTION_LENGTH,
  MAX_USER_TAG_NAME_LENGTH,
  type CreateUserTagRequest,
  type UpdateUserTagRequest,
  type UserTagDto,
  zCreateUserTagRequest,
  zUpdateUserTagRequest,
} from '@nyabase/common';
import { api } from '../../lib/api.js';
import { ApiError, errorMessage } from '../../lib/api-error.js';
import { queryKeys } from '../../lib/query-keys.js';
import { toast } from '../../hooks/use-toast.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table.js';
import { ConfirmDialog } from '../../components/layout/confirm-dialog.js';
import { EmptyState } from '../../components/layout/empty-state.js';
import { FormField } from '../../components/layout/form-field.js';
import { ListSearch, matchesSearch } from '../../components/layout/list-search.js';
import { QueryView } from '../../components/layout/query-view.js';
import { SectionCard } from '../../components/layout/section-card.js';

export function useUserTagsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.userTags,
    queryFn: () => api.get<UserTagDto[]>('/admin/user-tags'),
    enabled,
  });
}

/** Compact multi-select checkbox grid for picking user tags (used on users & OIDC clients). */
export function UserTagSelector({
  tags,
  selectedIds,
  onChange,
  disabled,
  emptyHint = '暂无可用标签，可先在「用户 → 标签」中创建。',
}: {
  tags: UserTagDto[];
  selectedIds: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  emptyHint?: string;
}) {
  if (tags.length === 0) {
    return <p className="text-xs text-muted-foreground">{emptyHint}</p>;
  }
  const selected = new Set(selectedIds);
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange([...next]);
  };
  return (
    <div className="max-h-40 overflow-y-auto rounded-md border border-border p-2 space-y-1.5">
      {tags.map((tag) => (
        <label
          key={tag.id}
          className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-sm hover:bg-muted/50"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Checkbox
              checked={selected.has(tag.id)}
              disabled={disabled}
              onCheckedChange={() => toggle(tag.id)}
            />
            <span className="truncate font-medium">{tag.name}</span>
            {tag.description ? (
              <span className="truncate text-xs text-muted-foreground">{tag.description}</span>
            ) : null}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{tag.userCount} 人</span>
        </label>
      ))}
    </div>
  );
}

export function UserTagsPanel() {
  const qc = useQueryClient();
  const tagsQuery = useUserTagsQuery();
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<UserTagDto | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<UserTagDto | null>(null);

  const deleteTag = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/user-tags/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.userTags });
      void qc.invalidateQueries({ queryKey: queryKeys.users.admin });
      toast({ title: '标签已删除' });
      setDeleteTarget(null);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'USER_TAG_IN_USE') {
        toast({
          title: '标签仍被 OIDC 应用使用',
          description: '请先在对应 OIDC 应用的访问授权中移除该标签。',
          variant: 'destructive',
        });
        return;
      }
      toast({ title: '删除失败', description: errorMessage(error), variant: 'destructive' });
    },
  });

  return (
    <>
      <QueryView
        query={tagsQuery}
        resourceName="标签"
        loadingLabel="加载标签..."
        showEmpty={tagsQuery.data?.length === 0}
        empty={(
          <EmptyState
            title="暂无用户标签。"
            description="标签可用于组织用户并按标签授予 OIDC 应用登录权限。"
            action={(
              <Button onClick={() => setCreateOpen(true)}>
                <Plus className="h-4 w-4" />新建标签
              </Button>
            )}
          />
        )}
      >
        {(tags) => {
          const visible = tags.filter((tag) => matchesSearch(search, [tag.name, tag.description ?? '']));
          return (
            <SectionCard
              flush
              toolbar={(
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <ListSearch value={search} onChange={setSearch} placeholder="搜索标签名称或说明" />
                  <Button size="sm" onClick={() => setCreateOpen(true)}>
                    <Plus className="h-4 w-4" />新建标签
                  </Button>
                </div>
              )}
            >
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>标签名称</TableHead>
                    <TableHead>说明</TableHead>
                    <TableHead>关联用户</TableHead>
                    <TableHead>授权应用</TableHead>
                    <TableHead className="w-28 text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                        没有符合条件的标签
                      </TableCell>
                    </TableRow>
                  ) : visible.map((tag) => (
                    <TableRow key={tag.id}>
                      <TableCell>
                        <Badge variant="secondary" className="gap-1 font-normal">
                          <Tag className="h-3 w-3" />
                          {tag.name}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{tag.description ?? '—'}</TableCell>
                      <TableCell>{tag.userCount}</TableCell>
                      <TableCell>{tag.oidcClientCount}</TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-8 w-8"
                            aria-label={`编辑标签 ${tag.name}`}
                            onClick={() => setEditing(tag)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-8 w-8 text-muted-foreground hover:text-destructive"
                            aria-label={`删除标签 ${tag.name}`}
                            onClick={() => setDeleteTarget(tag)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </SectionCard>
          );
        }}
      </QueryView>

      {createOpen ? <TagEditorDialog onClose={() => setCreateOpen(false)} /> : null}
      {editing ? <TagEditorDialog tag={editing} onClose={() => setEditing(null)} /> : null}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除用户标签？"
        description={deleteTarget ? (
          <>
            将删除标签「<span className="font-semibold text-foreground">{deleteTarget.name}</span>」
            {deleteTarget.userCount > 0 ? `，并从 ${deleteTarget.userCount} 名用户身上移除该标签。` : '。'}
            {deleteTarget.oidcClientCount > 0
              ? ` 当前有 ${deleteTarget.oidcClientCount} 个 OIDC 应用正在引用它，请先移除应用授权。`
              : ''}
          </>
        ) : null}
        confirmLabel="删除"
        pendingLabel="删除中..."
        pending={deleteTag.isPending}
        onConfirm={() => { if (deleteTarget) deleteTag.mutate(deleteTarget.id); }}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
      />
    </>
  );
}

function TagEditorDialog({ tag, onClose }: { tag?: UserTagDto; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(tag?.name ?? '');
  const [description, setDescription] = useState(tag?.description ?? '');
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => {
      if (tag) {
        const parsed = zUpdateUserTagRequest.safeParse({
          expectedRevision: tag.revision,
          name: name.trim(),
          description: description.trim() || null,
        });
        if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查标签信息');
        const body: UpdateUserTagRequest = parsed.data;
        return api.patch<UserTagDto>(`/admin/user-tags/${tag.id}`, body);
      }
      const parsed = zCreateUserTagRequest.safeParse({
        name: name.trim(),
        description: description.trim() || null,
      });
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查标签信息');
      const body: CreateUserTagRequest = parsed.data;
      return api.post<UserTagDto>('/admin/user-tags', body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.userTags });
      void qc.invalidateQueries({ queryKey: queryKeys.users.admin });
      void qc.invalidateQueries({ queryKey: queryKeys.oidc.clients });
      toast({ title: tag ? '标签已更新' : '标签已创建' });
      onClose();
    },
    onError: (mutationError) => setError(errorMessage(mutationError)),
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{tag ? '编辑标签' : '新建标签'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <FormField
            id="user-tag-name"
            label="标签名称"
            hint={tag && tag.oidcClientCount > 0
              ? `不含空格和逗号，最多 ${MAX_USER_TAG_NAME_LENGTH} 字；改名会同步更新下游 OIDC 应用收到的 groups 声明`
              : `不含空格和逗号，最多 ${MAX_USER_TAG_NAME_LENGTH} 字`}
          >
            <Input
              id="user-tag-name"
              value={name}
              maxLength={MAX_USER_TAG_NAME_LENGTH}
              onChange={(event) => { setName(event.target.value); setError(null); }}
              placeholder="例如 ml-team、视觉组"
            />
          </FormField>
          <FormField id="user-tag-description" label="说明（可选）">
            <Input
              id="user-tag-description"
              value={description}
              maxLength={MAX_USER_TAG_DESCRIPTION_LENGTH}
              onChange={(event) => { setDescription(event.target.value); setError(null); }}
              placeholder="用途说明"
            />
          </FormField>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending ? '保存中...' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
