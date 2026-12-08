import { useQuery } from '@tanstack/react-query';
import type { InspectionKbDto } from '@nyabase/common';
import { api } from '../../lib/api.js';
import { INSPECTION_API } from '../../lib/inspection.js';
import { queryKeys } from '../../lib/query-keys.js';

/** The knowledge base, for category and family names; callers fall back to ids while it loads. */
export function useInspectionKb() {
  return useQuery({
    queryKey: queryKeys.inspection.kb,
    queryFn: () => api.get<InspectionKbDto>(`${INSPECTION_API}/knowledge-base`),
    staleTime: 5 * 60_000,
  });
}
