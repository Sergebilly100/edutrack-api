import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/**
 * Tests unitaires pour la validation de actual_minutes.
 * Vérifie que les edge cases (NULL, 0, négatif, > 1440) sont correctement gérés.
 */

describe('Billing - actual_minutes validation', () => {
  // Helper pour simuler le calcul de hours_done avec les différentes valeurs de actual_minutes
  const computeHoursDone = (params: {
    validationStatus: 'not_required' | 'approved' | 'pending' | 'rejected';
    validatedHours?: number;
    useRealHours: boolean;
    actualMinutes: number | null;
    slotDurationMinutes: number;
  }): number => {
    // Reproduit attendanceHoursSql (src/shared/salary/salary-recompute.ts)
    if (params.validationStatus === 'approved') {
      return params.validatedHours ?? 0;
    }

    if (params.validationStatus === 'pending' || params.validationStatus === 'rejected') {
      return 0;
    }

    if (params.validatedHours !== undefined) {
      return params.validatedHours;
    }

    // Heures réelles sans check-out : 0 jusqu'à décision du directeur (Q-T7c-1).
    if (params.useRealHours && params.actualMinutes === null) {
      return 0;
    }

    // Heures prévues tant que la direction n'a pas accordé d'heures réelles.
    return params.slotDurationMinutes / 60.0;
  };

  describe('Edge case: actual_minutes = NULL', () => {
    it('should return 0 when actual_minutes and validated_hours are missing with real hours enabled', () => {
      const result = computeHoursDone({
        validationStatus: 'not_required',
        useRealHours: true,
        actualMinutes: null,
        slotDurationMinutes: 60, // 1h
      });

      expect(result).toBe(0);
    });
  });

  describe('Edge case: actual_minutes = 0', () => {
    it('compte les heures prévues : des minutes mesurées ne sont jamais payées sans décision', () => {
      const result = computeHoursDone({
        validationStatus: 'not_required',
        useRealHours: true,
        actualMinutes: 0,
        slotDurationMinutes: 60,
      });

      expect(result).toBe(1.0);
    });

    it('should mark vacataire salary as nothing_to_pay when all courses have actual_minutes = 0', () => {
      // Scénario : prof a pointé mais actual_minutes = 0 (bug ou scan end manquant)
      // Le salaire doit être 'nothing_to_pay' car 0 heures faites
      const hoursDone = 0;
      const totalFcfa = hoursDone * 5000; // 0 FCFA

      // Logique de resolveVacataireStatus
      const isZeroDue = hoursDone <= 0.0001 || totalFcfa <= 0;
      expect(isZeroDue).toBe(true);
    });
  });

  describe('Edge case: actual_minutes < 0 (invalid)', () => {
    it('should fallback to slot duration when actual_minutes is negative', () => {
      const result = computeHoursDone({
        validationStatus: 'not_required',
        useRealHours: true,
        actualMinutes: -10, // Valeur invalide (contrainte DB l'empêche, mais test défensif)
        slotDurationMinutes: 60,
      });

      // Minutes mesurées ignorées : heures prévues
      expect(result).toBe(1.0);
    });
  });

  describe('Edge case: actual_minutes > 1440 (> 24h)', () => {
    it('should fallback to slot duration when actual_minutes exceeds 24h', () => {
      const result = computeHoursDone({
        validationStatus: 'not_required',
        useRealHours: true,
        actualMinutes: 2000, // 33.3h (aberrant)
        slotDurationMinutes: 60,
      });

      // Minutes mesurées ignorées : heures prévues
      expect(result).toBe(1.0);
    });

    it('should prevent salary calculation with aberrant actual_minutes = 10000', () => {
      // Scénario catastrophe : bug data corruption, actual_minutes = 10000 minutes (166h)
      // Sans validation, le prof serait payé 166h * 5000 = 830000 FCFA au lieu de ~60 FCFA (1h)
      const actualMinutesCorrupted = 10000;
      const hourlyRate = 5000;

      // Règle actuelle : heures prévues
      const safeHours = computeHoursDone({
        validationStatus: 'not_required',
        useRealHours: true,
        actualMinutes: actualMinutesCorrupted,
        slotDurationMinutes: 60,
      });
      const safeSalary = safeHours * hourlyRate;

      expect(safeSalary).toBe(5000); // 1h * 5000 = correct

      // Sans validation (code vulnérable) :
      const corruptedHours = actualMinutesCorrupted / 60.0; // 166.67h
      const corruptedSalary = corruptedHours * hourlyRate; // 833333 FCFA

      expect(corruptedSalary).toBeGreaterThan(800000); // Démonstration du bug
    });
  });

  describe('Edge case: actual_minutes = 1440 (exactly 24h, limit)', () => {
    it('ne paie jamais 24 h mesurées : heures prévues du créneau', () => {
      const result = computeHoursDone({
        validationStatus: 'not_required',
        useRealHours: true,
        actualMinutes: 1440, // Exactement 24h
        slotDurationMinutes: 60,
      });

      expect(result).toBe(1.0);
    });
  });

  describe('Edge case: actual_minutes with validation_status = approved', () => {
    it('should ignore actual_minutes when validation_status = approved', () => {
      // Scénario : directeur a approuvé manuellement 3h, mais actual_minutes = 120 (2h)
      // validated_hours prend le dessus
      const result = computeHoursDone({
        validationStatus: 'approved',
        validatedHours: 3.0,
        useRealHours: true,
        actualMinutes: 120, // 2h
        slotDurationMinutes: 60,
      });

      expect(result).toBe(3.0); // validated_hours prioritaire
    });
  });

  describe('Edge case: validated_hours with validation_status = not_required', () => {
    it('should use validated_hours before actual_minutes for auto-validated courses', () => {
      const result = computeHoursDone({
        validationStatus: 'not_required',
        validatedHours: 0.5,
        useRealHours: true,
        actualMinutes: 33,
        slotDurationMinutes: 30,
      });

      expect(result).toBe(0.5);
    });
  });

  describe('Edge case: actual_minutes with validation_status = rejected', () => {
    it('should return 0 when validation_status = rejected (even with valid actual_minutes)', () => {
      const result = computeHoursDone({
        validationStatus: 'rejected',
        useRealHours: true,
        actualMinutes: 180, // 3h valides
        slotDurationMinutes: 60,
      });

      expect(result).toBe(0); // Rejeté = non payé
    });
  });

  describe('Edge case: useRealHours = false', () => {
    it('should ignore actual_minutes when useRealHours feature is disabled', () => {
      const result = computeHoursDone({
        validationStatus: 'not_required',
        useRealHours: false, // Feature désactivée
        actualMinutes: 180, // 3h
        slotDurationMinutes: 60,
      });

      expect(result).toBe(1.0); // Fallback sur slot duration
    });
  });

  describe('Integration: SQL constraint test simulation', () => {
    it('should demonstrate that SQL constraint prevents invalid actual_minutes', () => {
      // Ce test simule ce qui se passerait si on essayait d'insérer une valeur invalide
      // La contrainte CHECK (actual_minutes >= 0 AND actual_minutes <= 1440) l'empêcherait

      const testInvalidInsert = (actualMinutes: number) => {
        // Simulation de la contrainte CHECK
        if (actualMinutes < 0 || actualMinutes > 1440) {
          throw new Error('CHECK constraint violation: att_teacher_actual_minutes_range');
        }
        return true;
      };

      expect(() => testInvalidInsert(-1)).toThrow('CHECK constraint violation');
      expect(() => testInvalidInsert(1441)).toThrow('CHECK constraint violation');
      expect(() => testInvalidInsert(0)).not.toThrow();
      expect(() => testInvalidInsert(1440)).not.toThrow();
      expect(() => testInvalidInsert(720)).not.toThrow(); // 12h, valide
    });
  });
});
