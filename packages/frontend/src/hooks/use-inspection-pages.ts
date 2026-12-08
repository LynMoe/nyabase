import { useInfiniteQuery } from '@tanstack/react-query';
import type { InspectionPage } from '@nyabase/common';
import { api } from '../lib/api.js';
import { inspectionPath } from '../lib/inspection.js';

export const INSPECTION_PAGE_SIZE = 50;

/**
 * A cursor-paginated inspector list that grows page by page ("加载更多"):
 * pages already read stay loaded, so rows do not jump.
 */
export function useInspectionPages<T>(
  queryKey: readonly unknown[],
  path: string,
  params: Record<string, string | number | undefined>,
) {
  return useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.get<InspectionPage<T>>(inspectionPath(path, { ...params, limit: INSPECTION_PAGE_SIZE, cursor: pageParam })),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
