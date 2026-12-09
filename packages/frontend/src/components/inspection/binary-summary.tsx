import type { InspectionBinaryDto, InspectionKbDto, InspectionVerdictDto } from '@nyabase/common';
import { Badge } from '../ui/badge.js';
import {
  BENIGN_CATEGORY,
  FACTS_STATE_LABEL,
  VERDICT_BY_LABEL,
  categoryName,
  familyName,
} from '../../lib/inspection.js';
import { formatBytes } from '../../lib/utils.js';

/** A verdict as one line: category (family), who decided and on what authority. */
export function VerdictLine({
  verdict,
  kb,
  suggestion = false,
}: {
  verdict: InspectionVerdictDto;
  kb: InspectionKbDto | undefined;
  /** A model suggestion never decides; it is labelled as such. */
  suggestion?: boolean;
}) {
  const family = familyName(kb, verdict.family);
  return (
    <div className="space-y-0.5" data-testid={suggestion ? 'binary-suggestion' : 'binary-verdict'}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={suggestion ? 'outline' : verdict.category === BENIGN_CATEGORY ? 'success' : 'warning'}>
          {suggestion ? '模型建议 · ' : ''}{categoryName(kb, verdict.category)}{family ? ` / ${family}` : ''}
        </Badge>
        {verdict.explainsProcess ? <Badge variant="secondary" className="font-normal">决定进程行为</Badge> : null}
      </div>
      <p className="text-xs text-muted-foreground">
        {VERDICT_BY_LABEL[verdict.by]}：{verdict.producer}{suggestion && verdict.confidence !== null ? `（置信度 ${verdict.confidence}）` : ''}
      </p>
    </div>
  );
}

/** Format, size, linkage, Go module path, UPX and YARA hits in one line each. */
export function FactsSummary({ binary }: { binary: InspectionBinaryDto }) {
  const facts = binary.facts;
  if (!facts) return <span className="text-xs text-muted-foreground">{FACTS_STATE_LABEL[binary.factsState]}</span>;
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="outline" className="font-normal">{facts.format}</Badge>
        <span className="text-muted-foreground">{formatBytes(facts.size)}</span>
        {facts.static === true ? <Badge variant="outline" className="font-normal">静态链接</Badge> : null}
        {facts.upx ? <Badge variant="warning" className="font-normal">UPX 加壳</Badge> : null}
        {facts.yara.map((rule) => <Badge key={rule} variant="destructive" className="font-normal">{rule}</Badge>)}
        {facts.incomplete?.length ? (
          <Badge variant="warning" className="font-normal" title={facts.incomplete.join('、')}>分析不完整</Badge>
        ) : null}
      </div>
      {facts.goPath ? <p className="break-all font-mono text-muted-foreground">Go：{facts.goPath}</p> : null}
    </div>
  );
}
