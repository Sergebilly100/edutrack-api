import { describe, expect, it, vi } from 'vitest';

import { StudentDossierRepository } from '../../src/modules/students/student-dossier.repository.js';
import type { TenantDb } from '../../src/shared/database/db.js';

describe('StudentDossierRepository.listEvents', () => {
  it('compose le détail du bulletin à la lecture sans exposer de nouveaux champs API', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [
      { type: 'report_card', date: '2026-07-18', label: 'Bulletin publié · T1',
        detail: 'Moyenne 16/20', schoolYearId: 'year-1', rank: 1, classHeadcount: 30 },
      { type: 'report_card', date: '2026-07-17', label: 'Bulletin publié · T2',
        detail: 'Moyenne 14/20', schoolYearId: 'year-1', rank: 2, classHeadcount: 30 },
      { type: 'document', date: '2026-07-16', label: 'Certificat',
        detail: 'fourni', schoolYearId: null, rank: null, classHeadcount: null },
    ] });
    const repository = new StudentDossierRepository({ execute } as unknown as TenantDb);

    expect(await repository.listEvents('student-1', null, { enrollments: true, payments: true, reportCards: true, enrollmentDocuments: true, profileDocuments: true })).toEqual([
      { type: 'report_card', date: '2026-07-18', label: 'Bulletin publié · T1',
        detail: 'Moyenne 16/20, rang 1er / 30', schoolYearId: 'year-1' },
      { type: 'report_card', date: '2026-07-17', label: 'Bulletin publié · T2',
        detail: 'Moyenne 14/20, rang 2ème / 30', schoolYearId: 'year-1' },
      { type: 'document', date: '2026-07-16', label: 'Certificat',
        detail: 'fourni', schoolYearId: null },
    ]);
    expect(execute).toHaveBeenCalledOnce();
  });
});

describe('StudentDossierRepository.listEvents — pièces du dossier', () => {
  const sqlOf = (call: unknown): string => {
    const query = call as { queryChunks: Array<{ value?: string[] } | string | unknown> };
    return JSON.stringify(query.queryChunks);
  };

  it('date une pièce d’inscription par sa dernière modification et se fie au statut, pas à file_url', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    const repository = new StudentDossierRepository({ execute } as unknown as TenantDb);
    await repository.listEvents('student-1', null, { enrollments: false, payments: false, reportCards: false, enrollmentDocuments: true, profileDocuments: true });
    const text = sqlOf(execute.mock.calls[0]![0]);
    // Remplacer une pièce met à jour updated_at (upsert) : la date ne doit plus rester celle de l'inscription.
    expect(text).toContain('sd.updated_at::date');
    expect(text).not.toContain('sd.created_at::date');
    // Un envoi enregistre r2_key sans file_url : l'ancien test sur file_url affichait « manquant » à tort.
    expect(text).toContain("WHEN 'provided' THEN 'fourni'");
    expect(text).not.toContain('sd.file_url IS NOT NULL');
    // Un document partagé remplacé (replaceDocumentFile) met à jour updated_at (migration 0120).
    expect(text).toContain('d.updated_at::date');
  });
});

describe('DocumentsRepository.replaceDocumentFile', () => {
  it('date le remplacement (updated_at) pour que le fil d’activité le montre', async () => {
    const { DocumentsRepository } = await import('../../src/modules/documents/documents.repository.js');
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    const statements: string[] = [];
    const tenantDb = {
      execute: vi.fn(async (query: Parameters<InstanceType<typeof PgDialect>['sqlToQuery']>[0]) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      }),
    };
    await new DocumentsRepository(tenantDb, tenantDb).replaceDocumentFile({ documentId: 'doc-1', name: 'Nouveau.pdf', r2Key: 'student/x/nouveau.pdf' });
    expect(statements[0]).toMatch(/UPDATE documents\s+SET name = \$1, r2_key = \$2, updated_at = NOW\(\)/);
  });
});
