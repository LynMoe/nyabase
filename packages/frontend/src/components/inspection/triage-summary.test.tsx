import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { InspectionBinaryTriageDto, InspectionKbDto, InspectionWorkloadRefDto } from '@nyabase/common';
import { TriageCell, TriageSection } from './triage-summary.js';

afterEach(cleanup);

const kb: InspectionKbDto = {
  version: 'kb-1',
  categories: [{ id: 'devtools', name: '开发工具', allowed: true, grey: false, defaultDisposition: 'ignore', description: '' }],
  families: [{ id: 'ai-coding-agents', category: 'devtools', name: 'AI 编程助手', aliases: [] }],
  signatureCount: 0,
  endpointCount: 0,
};
const workload = (name: string, owner: string): InspectionWorkloadRefDto => ({
  workloadId: `nyabase:${name}`, containerId: name, name, serverId: 's', serverName: 'host-1', ownerId: 'o', ownerUsername: owner,
});
const flagged: InspectionBinaryTriageDto = {
  status: 'needed',
  claim: { category: 'devtools', family: 'ai-coding-agents', source: 'model', confidence: 0.9 },
  profile: 'family:ai-coding-agents',
  clues: ['模型判断：开发工具 / ai-coding-agents（0.90）', '由 SSH 会话启动'],
  flags: [
    { kind: 'packed', workload: null, detail: '代码段熵 7.8' },
    { kind: 'exposed_listener', workload: workload('train-a', 'alice'), detail: '监听 0.0.0.0:8790' },
    { kind: 'inbound_other_user', workload: workload('train-a', 'alice'), detail: '来自 bob 的容器的连接' },
  ],
  flaggedWorkloads: [workload('train-a', 'alice')],
};
const auto: InspectionBinaryTriageDto = {
  status: 'auto', claim: null, profile: 'default:native', clues: ['仅回环，无对外网络'], flags: [], flaggedWorkloads: [],
};

describe('TriageCell', () => {
  it('shows the status chip and the distinct flag kinds for a case', () => {
    render(<TriageCell triage={flagged} />);
    const cell = screen.getByTestId('triage-cell');
    expect(within(cell).getByTestId('triage-chip').textContent).toBe('待分诊');
    expect(cell.textContent).toContain('加壳 / 高熵');
    expect(cell.textContent).toContain('监听非回环地址');
    expect(cell.textContent).toContain('被其他用户的容器连接');
  });

  it('shows the main clue for an automatic one and nothing for an unclassified one', () => {
    render(<TriageCell triage={auto} />);
    expect(screen.getByTestId('triage-chip').textContent).toBe('自动归类');
    expect(screen.getByTestId('triage-cell').textContent).toContain('仅回环，无对外网络');
    cleanup();
    render(<TriageCell triage={{ ...auto, status: null, clues: [] }} />);
    expect(screen.queryByTestId('triage-chip')).toBeNull();
  });
});

describe('TriageSection', () => {
  it('labels a knowledge-base content claim', () => {
    render(<TriageSection triage={{ ...flagged, claim: { category: 'devtools', family: 'ai-coding-agents', source: 'content', confidence: null } }} kb={kb} />);
    expect(screen.getByTestId('triage-claim').textContent).toBe('开发工具 / AI 编程助手（二进制内容符合知识库）');
  });

  it('lists claim, profile, clues and each flag with its container and owner', () => {
    render(<TriageSection triage={flagged} kb={kb} />);
    expect(screen.getByTestId('triage-claim').textContent).toBe('开发工具 / AI 编程助手（模型建议，置信度 0.9）');
    expect(screen.getByTestId('triage-profile').textContent).toBe('软件 AI 编程助手');
    expect(within(screen.getByTestId('triage-clues')).getAllByRole('listitem')).toHaveLength(2);
    const flags = within(screen.getByTestId('triage-flags')).getAllByRole('listitem');
    expect(flags).toHaveLength(3);
    expect(flags[0]?.textContent).toContain('程序本身');
    expect(flags[1]?.textContent).toContain('train-a');
    expect(flags[1]?.textContent).toContain('alice');
  });

  it('says so when the binary is not an undecided group anywhere', () => {
    render(<TriageSection triage={{ status: null, claim: null, profile: null, clues: [], flags: [], flaggedWorkloads: [] }} kb={kb} />);
    expect(screen.getByTestId('binary-triage').textContent).toContain('没有归类');
  });
});
