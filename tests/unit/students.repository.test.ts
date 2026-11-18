import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { StudentsRepository } from '../../src/modules/students/students.repository.js';

type SqlChunkLike = {
  value?: unknown;
  queryChunks?: unknown[];
};

const renderSql = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(renderSql).join('');
  if (typeof value !== 'object' || value === null) return '';

  const chunk = value as SqlChunkLike;
  if (Array.isArray(chunk.value)) return chunk.value.map(renderSql).join('');
  if (Array.isArray(chunk.queryChunks)) return chunk.queryChunks.map(renderSql).join('');
  return '';
};

const buildRepository = () => {
  let capturedSql = '';
  const db = {
    execute: vi.fn(async (query: ReturnType<typeof sql>) => {
      capturedSql = renderSql(query);
      return { rows: [] };
    }),
  };

  return {
    repository: new StudentsRepository(db, { execute: vi.fn() }),
    getCapturedSql: () => capturedSql,
  };
};

describe('StudentsRepository.getStudentAbsenceStats()', () => {
  // Règle présence élève (nov. 2026) : le dénominateur est le nombre de cours où l'appel
  // de l'élève a été fait, pas les cours planifiés (à venir, non assurés ou sans appel).
  it('calcule le taux sur les cours avec appel de l’élève et normalise la matière', async () => {
    const { repository, getCapturedSql } = buildRepository();

    await repository.getStudentAbsenceStats({
      from: '2026-06-01',
      to: '2026-08-30',
      subject: ' Mathématiques ',
      min_absences: 1,
    });

    const query = getCapturedSql();
    expect(query).toContain('WITH student_recorded AS');
    expect(query).toContain('FROM attendances_student ast');
    expect(query).toContain('sr.student_id = sa.student_id AND sr.class_id = sa.class_id');
    expect(query).toContain('regexp_replace');
    expect(query).not.toContain('active_period_by_day');
  });

  it('filtre au niveau de la classe résolue, y compris avec une classe explicite', async () => {
    const { repository, getCapturedSql } = buildRepository();
    await repository.getStudentAbsenceStats({
      from: '2026-06-01', to: '2026-06-30', min_absences: 1,
      level_id: '66f048d8-d053-48e2-b4a8-7fce3ebc3ed8',
      class_id: '66f048d8-d053-48e2-b4a8-7fce3ebc3ed9',
    });
    expect(getCapturedSql()).toContain('c.level_id = ');
    expect(getCapturedSql()).toContain('c.id = ');
    expect(getCapturedSql()).toContain('INNER JOIN classes c ON c.id = sa.class_id');
    expect(getCapturedSql()).toContain("membership_enrollment.status = 'confirmed'");
    expect(getCapturedSql()).toContain('membership_enrollment.class_id = c.id');
  });
});

describe('StudentsRepository.getStudentAbsenceDetails()', () => {
  it('applique niveau et classe côté SQL aux détails', async () => {
    const { repository, getCapturedSql } = buildRepository();
    await repository.getStudentAbsenceDetails('66f048d8-d053-48e2-b4a8-7fce3ebc3ed8', {
      from: '2026-06-01', to: '2026-06-30',
      level_id: '66f048d8-d053-48e2-b4a8-7fce3ebc3ed9',
      class_id: '66f048d8-d053-48e2-b4a8-7fce3ebc3ed0',
    });
    expect(getCapturedSql()).toContain('student_class.level_id = ');
    expect(getCapturedSql()).toContain('COALESCE(c.id, student_class.id) = ');
  });
});

describe('StudentsRepository.listStudents()', () => {
  it('filtre le répertoire historique sur la classe de l’inscription annuelle, dans la liste et le total', async () => {
    const queries: string[] = [];
    const db = { execute: vi.fn(async (query: ReturnType<typeof sql>) => {
      queries.push(renderSql(query));
      return { rows: [] };
    }) };
    await new StudentsRepository(db, { execute: vi.fn() }).listStudents({
      page: 1, limit: 20,
      school_year_id: '66f048d8-d053-48e2-b4a8-7fce3ebc3ed8',
      level_id: '66f048d8-d053-48e2-b4a8-7fce3ebc3ed9',
      search: 'Aya',
    }, 'history');
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query).toContain('INNER JOIN LATERAL');
      expect(query).toContain('FROM enrollments e');
      expect(query).toContain('e.school_year_id = ');
      expect(query).toContain('c.level_id = ');
      expect(query).toContain('c.school_year_id = e.school_year_id');
      expect(query).toContain('e.student_id = s.id');
      expect(query).not.toContain('s.class_id = ');
    }
    expect(queries[0]).toContain('matched.class_name');
  });

  it('exige une inscription confirmée dans la requête de liste et de total', async () => {
    const queries: string[] = [];
    const db = { execute: vi.fn(async (query: ReturnType<typeof sql>) => {
      queries.push(renderSql(query));
      return { rows: [] };
    }) };
    await new StudentsRepository(db).listStudents({ page: 1, limit: 20 });
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query).toContain("membership_enrollment.status = 'confirmed'");
      expect(query).toContain('membership_enrollment.student_id = s.id');
      expect(query).toContain("status = 'active'");
      expect(query).not.toContain("e.status IN ('pending_cashier', 'pending_dossier')");
    }
  });

  it('applique le niveau à la liste et au total sans relâcher la confirmation', async () => {
    const queries: string[] = [];
    const db = { execute: vi.fn(async (query: ReturnType<typeof sql>) => {
      queries.push(renderSql(query));
      return { rows: [] };
    }) };
    await new StudentsRepository(db).listStudents({
      page: 1, limit: 20,
      level_id: '66f048d8-d053-48e2-b4a8-7fce3ebc3ed8',
      class_id: '66f048d8-d053-48e2-b4a8-7fce3ebc3ed9',
    });
    for (const query of queries) {
      expect(query).toContain('c.level_id = ');
      expect(query).toContain('s.class_id = ');
      expect(query).toContain("membership_enrollment.status = 'confirmed'");
    }
  });

  it('préserve la recherche financière des anciens dossiers sans les inscrire dans la liste scolaire', async () => {
    const { repository, getCapturedSql } = buildRepository();
    await repository.listStudents({ page: 1, limit: 10, search: 'Ancien' }, 'financial');
    expect(getCapturedSql()).toContain('FROM student_financial_status');
    expect(getCapturedSql()).toContain('FROM payments');
    expect(getCapturedSql()).toContain('FROM enrollments e WHERE e.student_id = s.id');
    expect(getCapturedSql()).not.toContain("sy.status = 'active'");
  });
});

describe('StudentsRepository.findCurrentConfirmedSchoolYear()', () => {
  it('réutilise la portée C24, y compris l’activité de l’élève et de sa classe', async () => {
    const { repository, getCapturedSql } = buildRepository();
    await repository.findCurrentConfirmedSchoolYear('66f048d8-d053-48e2-b4a8-7fce3ebc3ed8');
    const query = getCapturedSql();
    expect(query).toContain("school_year.status = 'active'");
    expect(query).toContain("membership_enrollment.status = 'confirmed'");
    expect(query).toContain('membership_student.is_active = true');
    expect(query).toContain('membership_class.is_active = true');
    expect(query).toContain('membership_enrollment.school_year_id = school_year.id');
  });
});
