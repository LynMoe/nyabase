import type {
  InspectionBinaryDetailDto,
  InspectionBinaryDto,
  InspectionFindingDetailDto,
  InspectionFindingDto,
  InspectionKbDto,
  InspectionOverviewDto,
  InspectionPage,
  InspectionSensorDto,
  InspectionSensorEnrollmentDto,
  PutInspectionVerdictRequest,
} from '@nyabase/common';
import type { Api } from './api.js';

const base = '/admin/inspection';

/**
 * Typed wrapper over the inspection admin API (`/api/admin/inspection/*`, answered by the
 * inspector through the Backend gateway). Reads need user_admin, writes admin.
 */
export class InspectionClient {
  constructor(private readonly api: Api) {}

  overview(): Promise<InspectionOverviewDto> {
    return this.api.get(`${base}/overview`);
  }

  sensors(): Promise<InspectionSensorDto[]> {
    return this.api.get(`${base}/sensors`);
  }

  createSensorEnrollment(serverId: string): Promise<InspectionSensorEnrollmentDto> {
    return this.api.post(`${base}/sensor-enrollments`, { serverId });
  }

  findings(
    query: { containerId?: string; active?: boolean; grade?: string; category?: string; limit?: number } = {},
  ): Promise<InspectionPage<InspectionFindingDto>> {
    return this.api.get(`${base}/findings`, query);
  }

  finding(id: string): Promise<InspectionFindingDetailDto> {
    return this.api.get(`${base}/findings/${id}`);
  }

  binaries(
    query: { state?: 'undecided' | 'decided' | 'all'; running?: 'true' | 'false' | 'all'; triage?: 'needed' | 'awaiting' | 'auto' | 'all'; limit?: number } = {},
  ): Promise<InspectionPage<InspectionBinaryDto>> {
    return this.api.get(`${base}/binaries`, query);
  }

  binary(sha256: string): Promise<InspectionBinaryDetailDto> {
    return this.api.get(`${base}/binaries/${sha256}`);
  }

  putVerdict(sha256: string, verdict: PutInspectionVerdictRequest): Promise<InspectionBinaryDto> {
    return this.api.put(`${base}/binaries/${sha256}/verdict`, verdict);
  }

  deleteVerdict(sha256: string): Promise<InspectionBinaryDto> {
    return this.api.delete(`${base}/binaries/${sha256}/verdict`);
  }

  knowledgeBase(): Promise<InspectionKbDto> {
    return this.api.get(`${base}/knowledge-base`);
  }
}
