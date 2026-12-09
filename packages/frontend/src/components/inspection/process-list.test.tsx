import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { InspectionProcessDto } from '@nyabase/common';
import { ArgvText, ProcessCard } from './process-list.js';

afterEach(cleanup);

const hostile = '<img src=x onerror=alert(1)> <script>alert(2)</script>';

function process(argv: string[]): InspectionProcessDto {
  return {
    pid: 41, startTicks: '9', comm: 'sh', argv, argvTruncated: false, exePath: '/bin/sh', exeSha256: null,
    uid: 0, cpuSeconds: 1.2, rssBytes: 2048, listening: [], remotes: [],
  };
}

describe('ProcessCard exited mark', () => {
  it('shows 已退出 only for a process that ended inside the evaluation window', () => {
    const { rerender } = render(<ProcessCard process={process(['sh'])} />);
    expect(screen.queryByTestId('process-exited')).toBeNull();
    rerender(<ProcessCard process={{ ...process(['sh']), exited: true }} />);
    expect(screen.getByTestId('process-exited').textContent).toBe('已退出');
  });
});

describe('ArgvText', () => {
  it('renders a hostile argv as text, never as markup', () => {
    const { container } = render(<ProcessCard process={process(['sh', '-c', hostile])} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByTestId('process-argv').textContent).toBe(`sh -c ${hostile}`);
  });

  it('collapses a long command line behind 展开全部 and shows the truncation mark', () => {
    const long = Array.from({ length: 40 }, (_, index) => `--argument-number-${index}=value`);
    render(<ArgvText argv={long} truncated />);
    const code = screen.getByTestId('process-argv');
    expect(code.className).toContain('line-clamp-3');
    expect(screen.getByText('命令行已被截断')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '展开全部' }));
    expect(code.className).not.toContain('line-clamp-3');
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(code.className).toContain('line-clamp-3');
  });

  it('leaves a short command line alone', () => {
    render(<ArgvText argv={['sleep', '60']} truncated={false} />);
    expect(screen.queryByRole('button', { name: '展开全部' })).toBeNull();
  });
});
