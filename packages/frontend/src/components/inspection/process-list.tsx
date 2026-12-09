import { useState } from 'react';
import type { InspectionProcessDto } from '@nyabase/common';
import { Badge } from '../ui/badge.js';
import { ARGV_COLLAPSED_LINES, estimatedLines, formatListening } from '../../lib/inspection.js';
import { cn, formatBytes } from '../../lib/utils.js';
import { Field, FieldGrid } from '../layout/form-field.js';
import { CopyableSha } from './copy-text.js';

/**
 * A process command line. The argv is user-controlled: it is only ever
 * rendered as text (React escapes it), never as markup.
 */
export function ArgvText({ argv, truncated }: { argv: readonly string[]; truncated: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const text = argv.join(' ');
  const long = estimatedLines(text) > ARGV_COLLAPSED_LINES;
  return (
    <div className="min-w-0">
      <code
        data-testid="process-argv"
        className={cn(
          'block whitespace-pre-wrap break-all rounded-md border bg-muted/30 p-2 font-mono text-xs',
          long && !expanded && 'line-clamp-3',
        )}
      >
        {text || '—'}
      </code>
      <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
        {long ? (
          <button type="button" className="underline-offset-4 hover:underline" onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : '展开全部'}
          </button>
        ) : null}
        {truncated ? <Badge variant="outline" className="font-normal">命令行已被截断</Badge> : null}
      </div>
    </div>
  );
}

export function ProcessCard({ process }: { process: InspectionProcessDto }) {
  return (
    <div className="space-y-3 rounded-md border p-3" data-testid="process-card">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-sm font-medium">{process.comm}</span>
        <span className="text-xs text-muted-foreground">pid {process.pid} · uid {process.uid}</span>
        {process.exited ? <Badge variant="outline" className="font-normal" data-testid="process-exited">已退出</Badge> : null}
        <span className="text-xs text-muted-foreground">
          CPU {Math.round(process.cpuSeconds)} 秒 · 内存 {formatBytes(process.rssBytes)}
        </span>
      </div>
      <ArgvText argv={process.argv} truncated={process.argvTruncated} />
      <FieldGrid min="14rem">
        <Field label="可执行文件" mono value={process.exePath} />
        <Field label="sha256" value={process.exeSha256 ? <CopyableSha sha256={process.exeSha256} /> : null} />
        <Field label="监听" mono value={process.listening.length ? formatListening(process.listening) : null} />
        <Field label="远端连接" mono value={process.remotes.length ? formatListening(process.remotes) : null} />
      </FieldGrid>
    </div>
  );
}

export function ProcessList({
  processes,
  emptyText = '进程已不在',
}: {
  processes: readonly InspectionProcessDto[];
  emptyText?: string;
}) {
  if (processes.length === 0) return <p className="text-sm text-muted-foreground">{emptyText}</p>;
  return (
    <div className="space-y-3">
      {processes.map((process) => <ProcessCard key={`${process.pid}:${process.startTicks}`} process={process} />)}
    </div>
  );
}
