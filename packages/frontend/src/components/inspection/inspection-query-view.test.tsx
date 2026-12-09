import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../../lib/api-error.js';
import { InspectionQueryView } from './inspection-query-view.js';

afterEach(cleanup);

function failed(error: unknown) {
  const refetch = vi.fn();
  return {
    refetch,
    query: { data: undefined, isPending: false, isFetching: false, isError: true, error, refetch },
  };
}

describe('InspectionQueryView', () => {
  it.each([
    [503, 'INSPECTOR_UNAVAILABLE'],
    [504, 'INSPECTOR_TIMEOUT'],
  ])('shows 巡查服务未连接 for %s %s instead of a generic error', (status, code) => {
    const { query, refetch } = failed(new ApiError(status, code, 'inspector down'));
    render(<InspectionQueryView query={query} resourceName="巡查概览" loadingLabel="加载">{() => <p>data</p>}</InspectionQueryView>);
    expect(screen.getByText('巡查服务未连接')).toBeTruthy();
    expect(screen.queryByText('无法加载巡查概览')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refetch).toHaveBeenCalled();
  });

  it('keeps the ordinary error state for other failures', () => {
    const { query } = failed(new ApiError(500, 'INTERNAL', 'boom'));
    render(<InspectionQueryView query={query} resourceName="巡查概览" loadingLabel="加载">{() => <p>data</p>}</InspectionQueryView>);
    expect(screen.queryByText('巡查服务未连接')).toBeNull();
    expect(screen.getByText('无法加载巡查概览')).toBeTruthy();
  });
});
