import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, RefreshCw, Settings, TriangleAlert } from 'lucide-react';
import type { OidcProviderStatusDto, OidcSigningKeyDto } from '@nyabase/common';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/api-error.js';
import { queryKeys } from '../../lib/query-keys.js';
import { toast } from '../../hooks/use-toast.js';
import { Alert, AlertDescription } from '../../components/ui/alert.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/layout/confirm-dialog.js';
import { SectionCard } from '../../components/layout/section-card.js';
import { TechnicalId } from '../../components/refs/technical-id.js';

export function OidcProviderCard({ status }: { status: OidcProviderStatusDto }) {
  const qc = useQueryClient();
  const [rotateOpen, setRotateOpen] = useState(false);

  const rotateKey = useMutation({
    mutationFn: () => api.post<OidcSigningKeyDto>('/admin/oidc-clients/signing-keys/rotate'),
    onSuccess: (next) => {
      void qc.invalidateQueries({ queryKey: queryKeys.oidc.status });
      toast({ title: '签名密钥已轮换', description: `新密钥 kid: ${next.kid}` });
      setRotateOpen(false);
    },
    onError: (error) => toast({
      title: '轮换失败',
      description: errorMessage(error),
      variant: 'destructive',
    }),
  });

  return (
    <SectionCard
      title="OIDC 身份提供者（IdP）"
      actions={status.enabled ? (
        <Button size="sm" variant="outline" onClick={() => setRotateOpen(true)}>
          <RefreshCw className="h-3.5 w-3.5" />轮换签名密钥
        </Button>
      ) : (
        <Button size="sm" variant="outline" asChild>
          <Link to="/system-settings">
            <Settings className="h-3.5 w-3.5" />前往系统设置
          </Link>
        </Button>
      )}
    >
      {!status.enabled ? (
        <Alert className="bg-muted/40">
          <TriangleAlert className="h-4 w-4" />
          <AlertDescription>
            尚未配置 <span className="font-mono">oidc.issuer</span>，当前 OIDC 协议端点处于关闭状态。请在「系统设置」填写面板的对外公开 Origin（如 <span className="font-mono">https://panel.example.org</span>）后启用。
          </AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3 md:grid-cols-2">
            <EndpointRow label="Issuer" value={status.issuer!} />
            <EndpointRow label="Discovery (.well-known)" value={status.discoveryUrl!} />
            <EndpointRow label="Authorization Endpoint" value={status.authorizeUrl!} />
            <EndpointRow label="Token Endpoint" value={status.tokenUrl!} />
            <EndpointRow label="UserInfo Endpoint" value={status.userinfoUrl!} />
            <EndpointRow label="JWKS URI" value={status.jwksUrl!} />
          </div>
          {status.keys.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
              <KeyRound className="h-3.5 w-3.5 shrink-0" />
              <span>签名密钥：</span>
              {status.keys.map((key) => (
                <Badge
                  key={key.id}
                  variant={key.status === 'active' ? 'success' : 'secondary'}
                  className="font-mono font-normal"
                >
                  {key.alg} · {key.kid}{key.status === 'retiring' ? '（过渡中）' : ''}
                </Badge>
              ))}
            </div>
          ) : null}
        </div>
      )}

      <ConfirmDialog
        open={rotateOpen}
        title="轮换 OIDC 签名密钥？"
        description="将生成新的 RS256 签名密钥并立即用于新签发的 ID Token；旧公钥会在 JWKS 中保留 24 小时，确保已有会话平滑过渡。"
        confirmLabel="确认轮换"
        pendingLabel="轮换中..."
        pending={rotateKey.isPending}
        onConfirm={() => rotateKey.mutate()}
        onOpenChange={setRotateOpen}
      />
    </SectionCard>
  );
}

function EndpointRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <TechnicalId label={label} value={value} kind="text" />
    </div>
  );
}
