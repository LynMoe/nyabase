import { createFileRoute, Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ShieldAlert, ShieldCheck, TriangleAlert, UserCircle } from 'lucide-react';
import {
  type OidcAuthorizeDecisionResponse,
  type OidcAuthorizeParams,
  type OidcAuthorizePreflightResponse,
  type OidcAuthorizePrepareResponse,
  OidcScope,
} from '@nyabase/common';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/api-error.js';
import { sanitizeInternalRedirect, terminateBrowserSession } from '../../lib/auth-session.js';
import { useAuthStore } from '../../store/auth.js';
import { usePublicSettings } from '../../hooks/use-public-settings.js';
import { useDocumentTitle } from '../../hooks/use-document-title.js';
import { Alert, AlertDescription } from '../../components/ui/alert.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card.js';
import { OIDC_SCOPE_LABELS } from '../../pages/oidc-clients-page/oidc-client-dialog.js';

function readAuthorizeParams(searchStr: string): OidcAuthorizeParams {
  const sp = new URLSearchParams(searchStr);
  const opt = (key: string) => sp.get(key) ?? undefined;
  return {
    client_id: sp.get('client_id') ?? '',
    redirect_uri: sp.get('redirect_uri') ?? '',
    response_type: sp.get('response_type') ?? '',
    scope: opt('scope'),
    state: opt('state'),
    nonce: opt('nonce'),
    code_challenge: opt('code_challenge'),
    code_challenge_method: opt('code_challenge_method'),
    prompt: opt('prompt'),
    max_age: opt('max_age'),
  };
}

function OidcAuthorizeScreen() {
  useDocumentTitle('应用授权');
  const { user, status } = useAuthStore();
  const { settings } = usePublicSettings();
  const navigate = useNavigate();
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const locationHref = useRouterState({ select: (s) => s.location.href });
  const params = useMemo(() => readAuthorizeParams(searchStr), [searchStr]);

  const [state, setState] = useState<OidcAuthorizePrepareResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const autoSubmittedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setState(null);
    autoSubmittedRef.current = false;

    if (status === 'anonymous') {
      void api.post<OidcAuthorizePreflightResponse>('/oidc/authorize/preflight', params)
        .then((result) => {
          if (cancelled) return;
          if (result.kind === 'redirect_error') window.location.replace(result.redirectTo);
          else setState(result);
        })
        .catch((error: unknown) => {
          if (!cancelled) setLoadError(errorMessage(error, '无法验证授权请求'));
        });
      return () => { cancelled = true; };
    }

    if (status !== 'authenticated' || !user || user.mustChangePassword) {
      return () => { cancelled = true; };
    }

    void api.post<OidcAuthorizePrepareResponse>('/oidc/authorize/prepare', params)
      .then(async (result) => {
        if (cancelled) return;
        if (result.kind === 'redirect_error') {
          window.location.replace(result.redirectTo);
          return;
        }
        if (result.kind === 'reauth_required') {
          void navigate({
            to: '/login',
            search: { redirect: sanitizeInternalRedirect(locationHref), reason: undefined, reauth: true },
            replace: true,
          });
          return;
        }
        if (result.kind === 'auto_approve' && !autoSubmittedRef.current) {
          autoSubmittedRef.current = true;
          setState(result);
          const approved = await api.post<OidcAuthorizeDecisionResponse>('/oidc/authorize/decision', {
            ...params,
            decision: 'approve',
          });
          if (!cancelled) window.location.replace(approved.redirectTo);
          return;
        }
        setState(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(errorMessage(error, '无法验证授权请求'));
      });

    return () => { cancelled = true; };
  }, [status, user, params, locationHref, navigate]);

  const submitDecision = async (decision: 'approve' | 'deny') => {
    setSubmitting(true);
    setLoadError(null);
    try {
      const response = await api.post<OidcAuthorizeDecisionResponse>('/oidc/authorize/decision', {
        ...params,
        decision,
      });
      window.location.replace(response.redirectTo);
    } catch (error: unknown) {
      setLoadError(errorMessage(error, '授权提交失败'));
      setSubmitting(false);
    }
  };

  const switchAccount = async () => {
    await terminateBrowserSession();
    void navigate({
      to: '/login',
      search: { redirect: sanitizeInternalRedirect(locationHref), reason: undefined, reauth: undefined },
      replace: true,
    });
  };

  return (
    <div className="flex min-h-dvh items-center justify-center bg-muted/40 px-4 py-8">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-1 text-center">
          <CardTitle className="text-xl">{settings.branding.title}</CardTitle>
          <CardDescription>OpenID Connect 身份授权</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {loadError ? (
            <Alert variant="destructive">
              <TriangleAlert className="h-4 w-4" />
              <AlertDescription>{loadError}</AlertDescription>
            </Alert>
          ) : null}
          {!state && !loadError ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {user?.mustChangePassword ? '请先完成密码修改...' : '正在验证授权请求...'}
            </p>
          ) : null}
          {state?.kind === 'auto_approve' ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              正在跳转到「{state.client.name}」...
            </p>
          ) : null}
          {state?.kind === 'fatal_error' ? (
            <OidcFatalErrorView error={state.error} description={state.description} />
          ) : null}
          {state?.kind === 'unauthorized' ? (
            <OidcUnauthorizedView
              clientName={state.client.name}
              username={user?.username}
              denyRedirectTo={state.denyRedirectTo}
              onSwitchAccount={() => { void switchAccount(); }}
            />
          ) : null}
          {state?.kind === 'consent' ? (
            <OidcConsentView
              consent={state}
              submitting={submitting}
              onSwitchAccount={() => { void switchAccount(); }}
              onApprove={() => { void submitDecision('approve'); }}
              onDeny={() => { void submitDecision('deny'); }}
            />
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

function OidcFatalErrorView({ error, description }: { error: string; description: string }) {
  return (
    <div className="space-y-4">
      <Alert variant="destructive">
        <TriangleAlert className="h-4 w-4" />
        <AlertDescription>
          <span className="block font-medium">授权请求无效（{error}）</span>
          <span className="mt-1 block text-xs">{description}</span>
        </AlertDescription>
      </Alert>
      <Button variant="outline" className="w-full" asChild><Link to="/">返回控制台</Link></Button>
    </div>
  );
}

function OidcUnauthorizedView({
  clientName,
  username,
  denyRedirectTo,
  onSwitchAccount,
}: {
  clientName: string;
  username?: string;
  denyRedirectTo: string;
  onSwitchAccount: () => void;
}) {
  return (
    <div className="space-y-4">
      <Alert variant="destructive">
        <ShieldAlert className="h-4 w-4" />
        <AlertDescription>
          <span className="block font-medium">无权访问「{clientName}」</span>
          <span className="mt-1 block text-xs">
            当前账号（@{username}）尚未获得此应用的标签或用户授权，请联系管理员开通后再试。
          </span>
        </AlertDescription>
      </Alert>
      <div className="flex flex-col gap-2">
        <Button variant="outline" onClick={() => { window.location.replace(denyRedirectTo); }}>返回应用</Button>
        <Button variant="outline" onClick={onSwitchAccount}>切换其他账号</Button>
        <Button variant="ghost" asChild><Link to="/">返回控制台</Link></Button>
      </div>
    </div>
  );
}

function OidcConsentView({
  consent,
  submitting,
  onSwitchAccount,
  onApprove,
  onDeny,
}: {
  consent: Extract<OidcAuthorizePrepareResponse, { kind: 'consent' }>;
  submitting: boolean;
  onSwitchAccount: () => void;
  onApprove: () => void;
  onDeny: () => void;
}) {
  return (
    <div className="space-y-4">
      <div className="space-y-1 rounded-md border border-border bg-muted/30 p-3">
        <p className="text-sm font-semibold text-foreground">{consent.client.name}</p>
        {consent.client.description ? (
          <p className="text-xs text-muted-foreground">{consent.client.description}</p>
        ) : null}
        <p className="font-mono text-xs text-muted-foreground">回调来源：{consent.client.redirectOrigin}</p>
      </div>
      <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <UserCircle className="h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{consent.user.displayName}</p>
            <p className="truncate font-mono text-xs text-muted-foreground">
              @{consent.user.username}{consent.user.email ? ` · ${consent.user.email}` : ''}
            </p>
          </div>
        </div>
        <Button size="sm" variant="ghost" onClick={onSwitchAccount}>切换</Button>
      </div>
      <div className="space-y-2">
        <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5" />
          该应用将获取以下信息：
        </p>
        <ul className="space-y-1.5 rounded-md border border-border p-3 text-sm">
          {consent.scopes.map((scope) => (
            <li key={scope} className="flex items-start justify-between gap-2">
              <span>{OIDC_SCOPE_LABELS[scope]?.description ?? scope}</span>
              <Badge variant="outline" className="shrink-0 font-mono text-[11px] font-normal">{scope}</Badge>
            </li>
          ))}
        </ul>
        {consent.scopes.includes(OidcScope.Email) && !consent.user.email ? (
          <p className="text-xs text-muted-foreground">
            提示：你的账号尚未设置邮箱，本次授权不会向该应用传递邮箱字段。
          </p>
        ) : null}
      </div>
      <div className="flex gap-2 pt-1">
        <Button variant="outline" className="flex-1" disabled={submitting} onClick={onDeny}>拒绝</Button>
        <Button className="flex-1" disabled={submitting} onClick={onApprove}>
          {submitting ? '正在授权...' : '授权并继续'}
        </Button>
      </div>
    </div>
  );
}

export const Route = createFileRoute('/oidc/authorize')({
  component: OidcAuthorizeScreen,
});
