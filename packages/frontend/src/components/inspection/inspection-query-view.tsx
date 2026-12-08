import type { ReactNode } from 'react';
import { Unplug } from 'lucide-react';
import { Button } from '../ui/button.js';
import { QueryView, type QueryLike } from '../layout/query-view.js';
import { isInspectorUnavailable } from '../../lib/inspection.js';

/** The Backend has no live link to the inspector (503 / 504): a state, not a crash. */
export function InspectorUnavailable({ onRetry }: { onRetry?: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center py-10 text-center" data-testid="inspector-unavailable">
      <Unplug className="mb-2 h-8 w-8 text-muted-foreground/50" />
      <p className="text-sm font-medium text-foreground">巡查服务未连接</p>
      <p className="mt-1 max-w-md text-xs text-muted-foreground">
        Backend 暂时联系不上巡查服务；已有的数据不受影响，连接恢复后再试。
      </p>
      {onRetry ? <Button size="sm" variant="outline" className="mt-4" onClick={onRetry}>重试</Button> : null}
    </div>
  );
}

/** `QueryView` that turns an unreachable inspector into 「巡查服务未连接」. */
export function InspectionQueryView<T>({
  query,
  resourceName,
  loadingLabel,
  empty,
  showEmpty,
  children,
}: {
  query: QueryLike<T>;
  resourceName: string;
  loadingLabel: string;
  empty?: ReactNode;
  showEmpty?: boolean;
  children: (data: T) => ReactNode;
}) {
  if (query.isError && query.data === undefined && isInspectorUnavailable(query.error)) {
    return <InspectorUnavailable onRetry={() => { void query.refetch(); }} />;
  }
  return (
    <QueryView query={query} resourceName={resourceName} loadingLabel={loadingLabel} empty={empty} showEmpty={showEmpty}>
      {children}
    </QueryView>
  );
}
