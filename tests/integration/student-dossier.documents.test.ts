import { describe, expect, it } from 'vitest';

import { getAuthHeaders, getSeedContext, queryTenant, request, tenantTable } from './setup.js';

type IdRow = { id: string };

const suffix = String(Date.now());

describe('dossier élève : pièces ajoutées ou remplacées dans le fil d’activité', () => {
  it('date une pièce d’inscription par son dernier envoi, la dit « fourni » et suit le remplacement d’un document partagé', async () => {
    const context = getSeedContext();
    const director = await getAuthHeaders('director');
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status='closed' WHERE status='active'`);
    const years = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ($1, '2113-09-01', '2114-06-30', '2114-05-01', 'active') RETURNING id::text`,
      [`dd-${suffix}`]
    );
    const levels = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, 99950, false) RETURNING id::text`,
      [`DD level ${suffix}`]
    );
    const classes = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`,
      [`DD class ${suffix}`, levels[0]!.id, years[0]!.id]
    );
    const students = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule) VALUES ($1::uuid, 'Pièces', 'Dossier', $2) RETURNING id::text`,
      [classes[0]!.id, `DD-${suffix}`]
    );
    const studentId = students[0]!.id;
    await queryTenant(
      `INSERT INTO ${tenantTable('enrollments')} (student_id,class_id,school_year_id,type,status) VALUES ($1::uuid,$2::uuid,$3::uuid,'new_registration','confirmed')`,
      [studentId, classes[0]!.id, years[0]!.id]
    );
    const types = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('required_document_types')} (level_id, name, is_mandatory) VALUES ($1::uuid, 'Acte de naissance', true) RETURNING id::text`,
      [levels[0]!.id]
    );
    // Ligne créée à l'inscription (octobre), pièce envoyée puis remplacée en novembre : un envoi enregistre r2_key sans file_url.
    await queryTenant(
      `INSERT INTO ${tenantTable('student_documents')} (student_id, document_type_id, status, r2_key, provided_at, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, 'provided', 'student/x/acte.pdf', '2113-11-20T10:00:00Z', '2113-10-01T08:00:00Z', '2113-11-20T10:00:00Z')`,
      [studentId, types[0]!.id]
    );
    // Document partagé ajouté en octobre, fichier remplacé le 5 décembre.
    await queryTenant(
      `INSERT INTO ${tenantTable('documents')} (entity_type, entity_id, type, name, r2_key, uploaded_by, created_at, updated_at)
       VALUES ('student', $1::uuid, 'autre', 'Certificat médical', 'student/x/certificat.pdf', $2::uuid, '2113-10-02T08:00:00Z', '2113-12-05T09:00:00Z')`,
      [studentId, context.directorUserId]
    );

    const response = await request().get(`/api/v1/students/${studentId}/dossier`).set(director);
    expect(response.status).toBe(200);
    const documents = response.body.events.filter((event: { type: string }) => event.type === 'document');
    expect(documents).toEqual([
      expect.objectContaining({ label: 'Certificat médical', detail: 'fourni', date: '2113-12-05' }),
      expect.objectContaining({ label: 'Acte de naissance', detail: 'fourni', date: '2113-11-20' }),
    ]);
  });
});
