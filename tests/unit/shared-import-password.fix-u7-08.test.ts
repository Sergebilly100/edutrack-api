import { describe, expect, it } from 'vitest';

import {
  assertNoSharedImportPasswordInProduction,
  isSharedImportPasswordForbidden,
} from '../../src/shared/config/shared-import-password.js';

describe('IMPORT_TEACHER_DEFAULT_PASSWORD en production (F2-U7-08)', () => {
  it('refuse le démarrage en production si la variable est définie', () => {
    const env = { NODE_ENV: 'production', IMPORT_TEACHER_DEFAULT_PASSWORD: 'Motdepasse2026' };
    expect(isSharedImportPasswordForbidden(env)).toBe(true);
    expect(() => assertNoSharedImportPasswordInProduction(env)).toThrow(/IMPORT_TEACHER_DEFAULT_PASSWORD/);
  });

  it('accepte l\'absence de la variable, une valeur vide, et tout autre environnement', () => {
    expect(() => assertNoSharedImportPasswordInProduction({ NODE_ENV: 'production' })).not.toThrow();
    expect(() => assertNoSharedImportPasswordInProduction({ NODE_ENV: 'production', IMPORT_TEACHER_DEFAULT_PASSWORD: '  ' })).not.toThrow();
    expect(() => assertNoSharedImportPasswordInProduction({ NODE_ENV: 'development', IMPORT_TEACHER_DEFAULT_PASSWORD: 'Motdepasse2026' })).not.toThrow();
    expect(() => assertNoSharedImportPasswordInProduction({ NODE_ENV: 'test', IMPORT_TEACHER_DEFAULT_PASSWORD: 'Motdepasse2026' })).not.toThrow();
  });
});
