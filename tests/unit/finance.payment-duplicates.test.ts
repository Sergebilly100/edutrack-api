import { describe, expect, it } from 'vitest';

import {
  classifyPaymentDuplicate, paymentDuplicateMessage, type PaymentDuplicateCandidate,
} from '../../src/modules/finance/payment-duplicates.js';

const candidate = (overrides: Partial<PaymentDuplicateCandidate> = {}): PaymentDuplicateCandidate => ({
  id: 'p1', student_id: 'awa', school_year_id: 'y1', amount: '47000.00', total_amount: null, payment_date: '2026-12-04',
  receipt_number: 'REC-20261204-0001', source: 'cashier_manual', provider_reference: null, school_receipt_reference: null,
  similar: false, ...overrides,
});
const input = { studentId: 'awa', schoolYearId: 'y1' };

describe('classifyPaymentDuplicate', () => {
  it('bloque une référence du même élève, quelle que soit la case où elle avait été recopiée', () => {
    const existing = candidate({ school_receipt_reference: 'RC-42' });
    expect(classifyPaymentDuplicate({ ...input, providerReference: ' rc-42 ' }, [existing])).toMatchObject({ level: 'blocked', field: 'providerReference' });
    expect(classifyPaymentDuplicate({ ...input, schoolReceiptReference: 'RC-42' }, [existing])).toMatchObject({ level: 'blocked', field: 'schoolReceiptReference' });
  });

  it('bloque une référence de transaction déjà utilisée par un autre élève', () => {
    const existing = candidate({ student_id: 'koffi', provider_reference: 'MM-1' });
    expect(classifyPaymentDuplicate({ ...input, providerReference: 'MM-1' }, [existing])).toMatchObject({ level: 'blocked', sameStudent: false });
  });

  it('signale sans bloquer un reçu de caisse partagé avec un autre élève de la même année', () => {
    const existing = candidate({ student_id: 'koffi', school_receipt_reference: 'RC-42' });
    expect(classifyPaymentDuplicate({ ...input, schoolReceiptReference: 'RC-42' }, [existing])).toMatchObject({ level: 'probable', sameStudent: false });
    expect(classifyPaymentDuplicate({ ...input, schoolReceiptReference: 'RC-42' }, [{ ...existing, school_year_id: 'y0' }])).toBeNull();
  });

  it('signale un paiement ressemblant, et ne dit rien sinon', () => {
    expect(classifyPaymentDuplicate(input, [candidate({ similar: true })])).toMatchObject({ level: 'probable', sameStudent: true });
    expect(classifyPaymentDuplicate(input, [candidate()])).toBeNull();
  });

  it('rédige un message qui désigne le paiement existant, part des alertes parents comprise', () => {
    const duplicate = classifyPaymentDuplicate(input, [candidate({ similar: true, total_amount: '50000.00' })])!;
    const message = paymentDuplicateMessage(duplicate).replace(/\s/g, ' ');
    expect(message).toContain('déjà dans le système');
    expect(message).toContain('REC-20261204-0001');
    expect(message).toContain('47 000 FCFA de scolarité sur un versement de 50 000 FCFA');
    expect(message).toContain('04/12/2026');
  });
});
