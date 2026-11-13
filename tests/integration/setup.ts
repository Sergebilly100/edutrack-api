import { afterAll, afterEach, beforeAll } from 'vitest';
import { setScheduleSubjectCheck, startTestApp, stopTestApp, truncateAttendanceTables } from '../support/school-harness.js';

export * from '../support/school-harness.js';

beforeAll(startTestApp);
afterEach(truncateAttendanceTables);
afterAll(stopTestApp);

/**
 * Audit T12 (C5) : depuis la migration 0087, un nouveau créneau exige une matière officielle et
 * une affectation professeur-matière-classe. Les fichiers qui portent sur autre chose (paie,
 * conduite, risque…) et insèrent leurs créneaux en SQL appellent cette fonction en tête de
 * fichier : leurs créneaux sont alors des créneaux « historiques », comme le jeu de départ du
 * harnais. L'API, elle, exige toujours `subject_id`.
 */
export const useLegacyScheduleFixtures = (): void => {
  beforeAll(() => setScheduleSubjectCheck(false));
  afterAll(() => setScheduleSubjectCheck(true));
};
