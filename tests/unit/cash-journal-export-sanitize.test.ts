import ExcelJS from 'exceljs';
import { describe, expect, it, vi } from 'vitest';

import { FinanceService } from '../../src/modules/finance/finance.service.js';

// Audit T6 (F-T6-04) : l'export Excel du journal de caisse neutralise les
// textes libres qui commencent comme une formule.
const row = (overrides: Record<string, unknown>) => ({
  id: 'p-1', student_id: 's-1', school_year_id: 'y-1', amount: '50000', method: 'cash', source: 'cashier_manual',
  status: 'cancelled', confirmed_by_user_id: 'u-1', provider_reference: null, school_receipt_reference: null,
  receipt_number: 'REC-20261111-0001', cancelled_at: '2026-11-11T08:00:00.000Z', cancelled_by_user_id: 'u-2',
  cancellation_reason: null, payment_date: '2026-11-11', paid_at: null, created_at: '2026-11-11T08:00:00.000Z',
  student_matricule: 'M-1', student_name: 'Awa Kone', class_id: 'c-1', class_name: '6e A',
  cancelled_by_name: 'Secrétaire', cancelled_by_active: true,
  ...overrides,
});

describe('exportCashJournalExcel', () => {
  it('préfixe d\'une apostrophe les textes qui ressemblent à une formule, garde les montants numériques', async () => {
    const repository = {
      listCashJournal: vi.fn(async () => [row({
        school_receipt_reference: '=HYPERLINK("http://exemple.test","clic")',
        cancellation_reason: '@SUM(A1:A9)',
        student_name: '+Awa',
      })]),
    };
    const service = new FinanceService(repository as never);

    const buffer = await service.exportCashJournalExcel({} as never);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Journal de caisse')!;
    const data = sheet.getRow(2);

    // Colonnes : 3 Élève, 5 Montant, 7 Référence, 11 Motif (les clés ne survivent pas à la relecture).
    expect(data.getCell(7).value).toBe('\'=HYPERLINK("http://exemple.test","clic")');
    expect(data.getCell(11).value).toBe('\'@SUM(A1:A9)');
    expect(data.getCell(3).value).toBe('\'+Awa');
    expect(data.getCell(5).value).toBe(50000);
  });
});
