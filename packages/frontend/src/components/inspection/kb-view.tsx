import type { InspectionKbDto } from '@nyabase/common';
import { Badge } from '../ui/badge.js';
import { SectionCard } from '../layout/section-card.js';
import { DISPOSITION_LABEL } from '../../lib/inspection.js';

type Category = InspectionKbDto['categories'][number];

const GROUPS: ReadonlyArray<{ key: string; title: string; pick: (category: Category) => boolean }> = [
  { key: 'allowed', title: '允许', pick: (category) => category.allowed },
  { key: 'grey', title: '灰色', pick: (category) => !category.allowed && category.grey },
  { key: 'prohibited', title: '违规', pick: (category) => !category.allowed && !category.grey },
];

/** The knowledge base, read only: categories by class, with the families of each. */
export function KnowledgeBaseView({ kb }: { kb: InspectionKbDto }) {
  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground" data-testid="kb-counts">
        版本 <span className="font-mono">{kb.version}</span> · {kb.categories.length} 个类别 · {kb.families.length} 个家族 ·
        {' '}{kb.signatureCount} 条特征 · {kb.endpointCount} 个已知端点
      </p>
      {GROUPS.map((group) => {
        const categories = kb.categories.filter(group.pick);
        if (categories.length === 0) return null;
        return (
          <SectionCard key={group.key} title={`${group.title}（${categories.length}）`} testId={`kb-group-${group.key}`}>
            <ul className="space-y-4">
              {categories.map((category) => {
                const families = kb.families.filter((family) => family.category === category.id);
                return (
                  <li key={category.id} className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{category.name}</span>
                      <span className="font-mono text-xs text-muted-foreground">{category.id}</span>
                      <Badge variant="outline" className="font-normal">默认：{DISPOSITION_LABEL[category.defaultDisposition]}</Badge>
                    </div>
                    <p className="text-sm text-muted-foreground">{category.description}</p>
                    {families.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {families.map((family) => (
                          <Badge
                            key={family.id}
                            variant="secondary"
                            className="font-normal"
                            title={family.aliases.length ? `别名：${family.aliases.join('、')}` : undefined}
                          >
                            {family.name}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </SectionCard>
        );
      })}
    </div>
  );
}
