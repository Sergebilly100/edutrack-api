import { describe, expect, it } from 'vitest';

import { isExportedColumn, toCsvCell } from '../../src/modules/admin/admin.export.js';

// Audit F-T7-38 : export complet des données d'une école.
describe('export des données d\'une école', () => {
  it('n\'exporte aucun secret', () => {
    for (const column of ['password_hash', 'qr_token', 'refresh_token_hash', 'sms_api_key', 'otp_code', 'client_secret']) {
      expect(isExportedColumn(column)).toBe(false);
    }
    for (const column of ['name', 'phone', 'matricule', 'amount_fcfa', 'seal_original_key']) {
      expect(isExportedColumn(column)).toBe(true);
    }
  });

  it('écrit des cellules CSV sûres pour un tableur français', () => {
    expect(toCsvCell(null)).toBe('');
    expect(toCsvCell('Koné; Awa')).toBe('"Koné; Awa"');
    expect(toCsvCell('Il a dit "oui"')).toBe('"Il a dit ""oui"""');
    expect(toCsvCell('ligne 1\nligne 2')).toBe('"ligne 1\nligne 2"');
    expect(toCsvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(toCsvCell('@SUM(A1)')).toBe('\'@SUM(A1)');
    expect(toCsvCell('-1500')).toBe('-1500');
    expect(toCsvCell('+225 07 00 00 00 00')).toBe('+225 07 00 00 00 00');
    expect(toCsvCell(new Date('2026-11-12T08:00:00.000Z'))).toBe('2026-11-12T08:00:00.000Z');
    expect(toCsvCell({ a: 1 })).toBe('"{""a"":1}"');
  });
});
