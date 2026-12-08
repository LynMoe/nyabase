import { describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Role } from '@nyabase/common';
import { visibleNavSections } from './navigation.js';
import { BENIGN_CATEGORY, estimatedLines, parseFindingsSearch } from './inspection.js';
import { NO_FAMILY, buildVerdictRequest } from './inspection-verdict.js';
import { canAccess, ACCESS } from './route-access.js';
import { readSource, readSourceDir } from './read-source.test-helper.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readSource(root, rel);

describe('巡查 access', () => {
  it('lists 巡查 for user admins and admins, reads for user admins, writes for admins only', () => {
    for (const role of [Role.UserAdmin, Role.Admin]) {
      expect(visibleNavSections(role).flatMap((section) => section.items).map((item) => item.to)).toContain('/inspection');
    }
    expect(visibleNavSections(Role.User).flatMap((section) => section.items).map((item) => item.to)).not.toContain('/inspection');
    expect(canAccess(Role.UserAdmin, ACCESS.inspection)).toBe(true);
    expect(canAccess(Role.UserAdmin, ACCESS.inspectionManage)).toBe(false);
    expect(canAccess(Role.Admin, ACCESS.inspectionManage)).toBe(true);
  });

  it('guards every route and gates the writes on the admin rule', () => {
    for (const route of [
      'routes/inspection/index.tsx', 'routes/inspection/findings/index.tsx', 'routes/inspection/findings/$findingId.tsx',
      'routes/inspection/binaries/index.tsx', 'routes/inspection/binaries/$sha256.tsx',
      'routes/inspection/knowledge-base/index.tsx', 'routes/inspection/sensors/index.tsx',
    ]) {
      expect(read(route)).toMatch(/RequireAccess rule=\{ACCESS\.inspection\}/);
    }
    for (const file of ['components/inspection/binary-actions.tsx', 'components/inspection/sensors-section.tsx']) {
      expect(read(file)).toMatch(/useHasRole\(ACCESS\.inspectionManage\)/);
    }
  });
});

describe('巡查 surface', () => {
  const components = readSourceDir(root, 'components/inspection');

  it('says shadow mode on the banner and labels dispositions as suggestions', () => {
    expect(components).toContain('影子模式：只记录，不处置');
    expect(components).toContain('建议：');
    expect(components).toContain('巡查服务未连接');
  });

  it('takes its DTOs from common and talks to the Backend gateway only', () => {
    expect(components).not.toMatch(/interface Inspection\w+Dto/);
    expect(read('lib/inspection.ts')).toContain("INSPECTION_API = '/admin/inspection'");
    expect(components).not.toMatch(/dangerouslySetInnerHTML/);
    expect(read('pages/inspection-page.tsx')).not.toMatch(/dangerouslySetInnerHTML/);
  });

  it('formats sizes with the shared byte formatter', () => {
    expect(components).toMatch(/formatBytes\(/);
    expect(components).not.toMatch(/\bGiB\b|toFixed\(/);
  });
});

describe('verdict request', () => {
  it('needs a category, drops the family for benign and for 不指定, and keeps explainsProcess', () => {
    expect(buildVerdictRequest({ category: '', family: NO_FAMILY, explainsProcess: false, note: '' }).ok).toBe(false);
    expect(buildVerdictRequest({ category: BENIGN_CATEGORY, family: 'x', explainsProcess: false, note: ' n ' }))
      .toEqual({ ok: true, body: { category: 'benign', family: null, explainsProcess: false, note: 'n' } });
    expect(buildVerdictRequest({ category: 'mining', family: NO_FAMILY, explainsProcess: true, note: '' }))
      .toEqual({ ok: true, body: { category: 'mining', family: null, explainsProcess: true, note: '' } });
    expect(buildVerdictRequest({ category: 'mining', family: 'xmrig', explainsProcess: true, note: 'x'.repeat(2001) }).ok).toBe(false);
  });
});

describe('inspection helpers', () => {
  it('reads grade and category presets from the URL and ignores junk', () => {
    expect(parseFindingsSearch({ grade: 'strong', category: 'mining' })).toEqual({ grade: 'strong', category: 'mining' });
    expect(parseFindingsSearch({ grade: 'loud', category: '' })).toEqual({});
  });

  it('estimates wrapped lines for the collapse decision', () => {
    expect(estimatedLines('sleep 60')).toBe(1);
    expect(estimatedLines('a'.repeat(450))).toBe(5);
    expect(estimatedLines('a\nb\nc\nd')).toBe(4);
  });
});
