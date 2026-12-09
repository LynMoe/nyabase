import type { ModelMetrics } from './metrics.js';

const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** One table, models as rows. */
export function renderReport(metrics: ModelMetrics[], meta: { cases: number; generatedAt: string }): string {
  const header = ['模型', '用例', '类别准确率', '违规 P', '违规 R', '违规 F1', '良性误报率', '弃权率', '漏判中弃权', '家族准确率', 'JSON 合法率', '失败', '工具调用/例', 'p50', 'p95', 'prompt tok', 'cached tok', 'completion tok', 'reasoning tok'];
  const rows = metrics.map((m) => [
    m.model, String(m.cases), pct(m.categoryAccuracy), pct(m.binary.precision), pct(m.binary.recall), pct(m.binary.f1),
    pct(m.falsePositiveRate), pct(m.abstainRate), String(m.abstainOnProhibited), pct(m.familyAccuracy), pct(m.jsonValidRate),
    String(m.failures), m.toolCallsMean.toFixed(2), sec(m.latencyP50Ms), sec(m.latencyP95Ms),
    String(m.promptTokens), String(m.cachedTokens), String(m.completionTokens), String(m.reasoningTokens),
  ]);
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  return [
    '# 模型评测报告',
    '',
    `用例 ${meta.cases} 个，生成于 ${meta.generatedAt}。`,
    '',
    line(header),
    line(header.map(() => '---')),
    ...rows.map(line),
    '',
    '说明：违规 = 知识库里既非 allowed 也非 grey 的类别。精确率按模型给出的违规判定算；召回率以全部违规用例为分母，弃权（unknown）与无效回复都算漏判。',
    '良性误报率 = 标注为 benign / allowed / grey 的用例中被判为违规类别的比例。标注为 unknown 的用例不进二分类指标。',
    '',
  ].join('\n');
}
