import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { InspectionBinaryDetailDto, InspectionKbDto } from '@nyabase/common';
import { FACTS_STATE_LABEL } from '../../lib/inspection.js';
import { Button } from '../ui/button.js';
import { Field, FieldGrid } from '../layout/form-field.js';
import { SectionCard } from '../layout/section-card.js';
import { FactsSummary, VerdictLine } from './binary-summary.js';
import { CopyableSha } from './copy-text.js';
import { ProcessCard } from './process-list.js';
import { TriageSection } from './triage-summary.js';
import { WorkloadRef } from './workload-ref.js';

function FactsJson({ facts }: { facts: Record<string, unknown> | null }) {
  const [open, setOpen] = useState(false);
  if (facts === null) return <p className="text-sm text-muted-foreground">没有分析结果</p>;
  return (
    <div className="space-y-2">
      <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        {open ? '收起 facts' : '展开 facts'}
      </Button>
      {open ? (
        <pre data-testid="binary-facts-json" className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/30 p-3 font-mono text-xs">
          {JSON.stringify(facts, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}

/** One binary: identity, verdict and suggestion, facts, where it runs. */
export function BinaryDetail({ binary, kb }: { binary: InspectionBinaryDetailDto; kb: InspectionKbDto | undefined }) {
  return (
    <div className="space-y-6">
      <SectionCard title="概况">
        <FieldGrid min="14rem">
          <Field label="sha256" value={<CopyableSha sha256={binary.sha256} full />} className="sm:col-span-2" />
          <Field
            label="路径"
            mono
            value={binary.exePaths.length ? binary.exePaths.map((path) => <div key={path} className="break-all">{path}</div>) : null}
          />
          <Field label="进程 / 容器" value={`${binary.processCount} / ${binary.workloadCount}`} />
          <Field label="首次出现" value={new Date(binary.firstSeenAt).toLocaleString('zh-CN')} />
          <Field label="最近出现" value={new Date(binary.lastSeenAt).toLocaleString('zh-CN')} />
          <Field label="分析状态" value={FACTS_STATE_LABEL[binary.factsState]} />
          {binary.extractorVersion ? <Field label="分析器版本" mono value={binary.extractorVersion} /> : null}
          <Field label="特征" value={binary.facts ? <FactsSummary binary={binary} /> : null} />
        </FieldGrid>
      </SectionCard>
      <TriageSection triage={binary.triage} kb={kb} />
      <SectionCard title="裁决" description="人工裁决优先于镜像；模型建议不会决定任何事。">
        <div className="space-y-3">
          {binary.verdict ? <VerdictLine verdict={binary.verdict} kb={kb} /> : <p className="text-sm text-muted-foreground">待裁决</p>}
          {binary.verdict?.note ? <p className="whitespace-pre-wrap break-words text-sm">{binary.verdict.note}</p> : null}
          {binary.suggestion ? (
            <div className="space-y-1">
              <VerdictLine verdict={binary.suggestion} kb={kb} suggestion />
              {binary.suggestion.note ? <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{binary.suggestion.note}</p> : null}
            </div>
          ) : null}
        </div>
      </SectionCard>
      <SectionCard title="facts" description="提取器给出的事实：显著字符串、Go 模块与依赖、动态库。">
        <FactsJson facts={binary.factsJson} />
      </SectionCard>
      <SectionCard title={`容器（${binary.workloads.length}）`}>
        {binary.workloads.length === 0 ? <p className="text-sm text-muted-foreground">没有容器在运行它</p> : (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {binary.workloads.map((workload) => (
              <li key={workload.workloadId} className="rounded-md border p-3"><WorkloadRef workload={workload} /></li>
            ))}
          </ul>
        )}
      </SectionCard>
      <SectionCard title="代表进程" description="至多 5 个">
        {binary.processes.length === 0 ? <p className="text-sm text-muted-foreground">进程已不在</p> : (
          <div className="space-y-3">
            {binary.processes.map((process) => (
              <div key={`${process.workload.workloadId}:${process.pid}:${process.startTicks}`} className="space-y-1.5">
                <WorkloadRef workload={process.workload} />
                <ProcessCard process={process} />
              </div>
            ))}
          </div>
        )}
      </SectionCard>
    </div>
  );
}

export function BinaryLink({ sha256 }: { sha256: string }) {
  return (
    <Link to="/inspection/binaries/$sha256" params={{ sha256 }} className="font-mono text-xs underline-offset-4 hover:underline">
      {sha256.slice(0, 12)}
    </Link>
  );
}
