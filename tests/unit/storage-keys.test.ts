import { describe, expect, it } from 'vitest';

import { buildTenantStorageKey, STORAGE_FOLDERS, tenantFolderPrefix } from '../../src/shared/storage/storage-keys.js';

describe('organisation des fichiers R2', () => {
  it('range par école puis par type de document lisible', () => {
    expect(buildTenantStorageKey('school_alpha', STORAGE_FOLDERS.logo, 'a.png')).toBe('school_alpha/logo/a.png');
    expect(buildTenantStorageKey('school_alpha', STORAGE_FOLDERS.sealSignature, 'x-processed.png')).toBe('school_alpha/cachet-signature/x-processed.png');
    expect(buildTenantStorageKey('school_alpha', STORAGE_FOLDERS.billingExports, 'bilan.pdf')).toBe('school_alpha/exports-facturation/bilan.pdf');
    expect(buildTenantStorageKey('school_alpha', STORAGE_FOLDERS.studentDocuments, 'a.pdf', 'eleve-1')).toBe('school_alpha/documents-eleves/eleve-1/a.pdf');
    expect(tenantFolderPrefix('school_alpha', STORAGE_FOLDERS.reportCards)).toBe('school_alpha/bulletins/');
  });

  it.each(['../x', 'a/b', '', '..', 'a b'])('refuse un segment dangereux %j', (segment) => {
    expect(() => buildTenantStorageKey('school_alpha', STORAGE_FOLDERS.logo, segment)).toThrow();
    expect(() => buildTenantStorageKey(segment, STORAGE_FOLDERS.logo, 'a.png')).toThrow();
  });
});
