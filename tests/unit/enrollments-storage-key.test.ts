import { describe, expect, it } from 'vitest';

import {
  buildStudentDocumentStorageKey,
  isStudentDocumentStorageKey,
} from '../../src/modules/enrollments/enrollments.service.js';

const SCHEMA = 'school_alpha';
const STUDENT = '11111111-1111-4111-8111-111111111111';

describe('clés de stockage des documents élèves (audit F-T1-02)', () => {
  it('accepte une clé construite par le serveur pour la même école et le même élève', () => {
    const key = buildStudentDocumentStorageKey(SCHEMA, STUDENT, 'abc.pdf');
    expect(key).toBe(`student-documents/${SCHEMA}/${STUDENT}/abc.pdf`);
    expect(isStudentDocumentStorageKey(key, SCHEMA, STUDENT)).toBe(true);
  });

  it.each([
    ['autre école', `student-documents/school_beta/${STUDENT}/abc.pdf`],
    ['autre élève', `student-documents/${SCHEMA}/22222222-2222-4222-8222-222222222222/abc.pdf`],
    ['préfixe trompeur', `student-documents/${SCHEMA}_x/${STUDENT}/abc.pdf`],
    ['autre dossier du bucket', `logos/${SCHEMA}/abc.png`],
    ['remontée de chemin', `student-documents/${SCHEMA}/${STUDENT}/../../school_beta/x.pdf`],
    ['sous-dossier', `student-documents/${SCHEMA}/${STUDENT}/sub/abc.pdf`],
    ['nom vide', `student-documents/${SCHEMA}/${STUDENT}/`],
  ])('refuse une clé %s', (_label, key) => {
    expect(isStudentDocumentStorageKey(key, SCHEMA, STUDENT)).toBe(false);
  });
});
