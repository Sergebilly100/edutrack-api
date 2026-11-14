/**
 * Audit Fix-Lot 4, F-T1-06 : l'upload des documents d'inscription se fiait au MIME annoncé
 * par le client. Le type réel est maintenant déduit des octets (comme le module `documents`) :
 * un HTML, un exécutable ou un fichier d'un autre type, renommé ou annoncé comme PDF/image,
 * est refusé avant tout envoi vers le stockage.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const r2 = vi.hoisted(() => ({
  uploads: [] as Array<{ key: string; size: number; contentType: string }>,
}));

vi.mock('../../src/shared/storage/r2.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/storage/r2.js')>()),
  isR2Configured: () => true,
  uploadBuffer: async (key: string, buffer: Buffer, contentType: string) => {
    r2.uploads.push({ key, size: buffer.length, contentType });
  },
}));

import { getAuthHeaders, queryTenant, request, tenantTable } from './setup.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const HTML = Buffer.from('<html><script>alert(document.cookie)</script></html>');
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]);

let studentId = '';
let documentTypeId = '';

const seedStudent = async (): Promise<void> => {
  const suffix = `l4-${Date.now()}`;
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
     VALUES ($1, '2092-09-01', '2093-06-30', 'draft') RETURNING id`,
    [`${suffix}-year`]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, 91, false) RETURNING id`,
    [`${suffix}-level`]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`${suffix}-class`, level!.id, year!.id]
  );
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
     VALUES ($1::uuid, 'Audit', 'L4', $2) RETURNING id`,
    [klass!.id, `${suffix}-001`]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'pending_dossier')`,
    [student!.id, klass!.id, year!.id]
  );
  const [documentType] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('required_document_types')} (level_id, name, is_mandatory)
     VALUES ($1::uuid, 'Extrait de naissance', true) RETURNING id`,
    [level!.id]
  );
  studentId = student!.id;
  documentTypeId = documentType!.id;
};

const upload = async (file: Buffer, filename: string, contentType: string) => {
  const headers = await getAuthHeaders('director');
  return request()
    .post(`/api/v1/students/${studentId}/enrollment-documents/upload`)
    .set(headers)
    .field('documentTypeId', documentTypeId)
    .attach('file', file, { filename, contentType });
};

const storedDocuments = () =>
  queryTenant<{ r2_key: string | null }>(
    `SELECT r2_key FROM ${tenantTable('student_documents')} WHERE student_id = $1::uuid`,
    [studentId]
  );

describe('F-T1-06 : téléversement des documents d\'inscription vérifié sur les octets', () => {
  beforeAll(seedStudent);
  beforeEach(async () => {
    r2.uploads.length = 0;
    await queryTenant(`DELETE FROM ${tenantTable('student_documents')} WHERE student_id = $1::uuid`, [studentId]);
  });

  it('refuse un HTML annoncé comme PDF, sans rien envoyer au stockage', async () => {
    const response = await upload(HTML, 'extrait.pdf', 'application/pdf');
    expect(response.status, JSON.stringify(response.body)).toBe(400);
    expect(response.body.code).toBe('INVALID_FILE_TYPE');
    expect(r2.uploads).toHaveLength(0);
    expect(await storedDocuments()).toHaveLength(0);
  });

  it('refuse un exécutable annoncé comme image', async () => {
    const response = await upload(EXE, 'photo.png', 'image/png');
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_FILE_TYPE');
    expect(r2.uploads).toHaveLength(0);
  });

  it('refuse un type générique application/octet-stream dont le contenu est un HTML', async () => {
    const response = await upload(HTML, 'extrait.pdf', 'application/octet-stream');
    expect(response.status).toBe(400);
    expect(r2.uploads).toHaveLength(0);
  });

  it('refuse un vrai PDF annoncé comme image PNG (type déclaré ≠ contenu)', async () => {
    const response = await upload(PDF, 'extrait.png', 'image/png');
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('FILE_MIME_MISMATCH');
    expect(r2.uploads).toHaveLength(0);
  });

  it('refuse un fichier vide', async () => {
    const response = await upload(Buffer.alloc(0), 'vide.pdf', 'application/pdf');
    expect(response.status).toBe(400);
    expect(r2.uploads).toHaveLength(0);
  });

  it('accepte un vrai PDF et le stocke avec le type réel', async () => {
    const response = await upload(PDF, 'extrait.pdf', 'application/pdf');
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(r2.uploads).toHaveLength(1);
    expect(r2.uploads[0]?.key).toMatch(/\.pdf$/);
    expect(r2.uploads[0]?.contentType).toBe('application/pdf');
  });

  it('accepte un PNG annoncé application/octet-stream (navigateurs) et le range comme PNG', async () => {
    const response = await upload(PNG, 'scan', 'application/octet-stream');
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(r2.uploads[0]?.key).toMatch(/\.png$/);
    expect(r2.uploads[0]?.contentType).toBe('image/png');
  });

  it('accepte un JPEG annoncé image/jpg (alias Android)', async () => {
    const response = await upload(JPEG, 'photo.jpg', 'image/jpg');
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(r2.uploads[0]?.key).toMatch(/\.jpg$/);
    expect(r2.uploads[0]?.contentType).toBe('image/jpeg');
  });
});
