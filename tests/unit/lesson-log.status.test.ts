import { describe, expect, it } from 'vitest';

import { lessonLogLateCutoff, resolveLessonLogStatus } from '../../src/shared/lesson-log/lesson-log-status.js';
import { instantAt, localParts, parseHm } from '../../src/shared/lesson-log/zoned-time.js';
import { decideEntryStatus, nextCourseDate } from '../../src/modules/lesson-log/lesson-log.service.js';
import { renderAutomaticReminder, renderReminderMessage } from '../../src/modules/lesson-log/lesson-log.messages.js';

const HOUR = 3_600_000;

describe('cahier de textes — statut d’une séance (calculé côté serveur)', () => {
  const heldEndAt = new Date('2026-11-23T08:30:00.000Z');

  it('séance sans entrée : « à rédiger » avant 48 h, « en retard » à 48 h pile et après', () => {
    const at = (hours: number) => new Date(heldEndAt.getTime() + hours * HOUR);
    expect(resolveLessonLogStatus({ entryStatus: null, heldEndAt, now: at(47.99), thresholdHours: 48 })).toBe('to_write');
    expect(resolveLessonLogStatus({ entryStatus: null, heldEndAt, now: at(48), thresholdHours: 48 })).toBe('late');
    expect(resolveLessonLogStatus({ entryStatus: 'draft', heldEndAt, now: at(72), thresholdHours: 48 })).toBe('late');
  });

  it('le seuil est un paramètre de l’école', () => {
    const now = new Date(heldEndAt.getTime() + 25 * HOUR);
    expect(resolveLessonLogStatus({ entryStatus: null, heldEndAt, now, thresholdHours: 24 })).toBe('late');
    expect(resolveLessonLogStatus({ entryStatus: null, heldEndAt, now, thresholdHours: 48 })).toBe('to_write');
    expect(lessonLogLateCutoff(now, 24).getTime()).toBe(now.getTime() - 24 * HOUR);
  });

  it('entrée envoyée = à valider, publiée = publiée, quel que soit le délai', () => {
    const now = new Date(heldEndAt.getTime() + 500 * HOUR);
    expect(resolveLessonLogStatus({ entryStatus: 'submitted', heldEndAt, now, thresholdHours: 48 })).toBe('to_validate');
    expect(resolveLessonLogStatus({ entryStatus: 'published', heldEndAt, now, thresholdHours: 48 })).toBe('published');
  });

  it('fin du cours lue dans le fuseau de l’école (Abidjan = UTC, Paris = UTC+1 en hiver)', () => {
    expect(instantAt('2026-11-23', '08:30', 'Africa/Abidjan').toISOString()).toBe('2026-11-23T08:30:00.000Z');
    expect(instantAt('2026-11-23', '08:30', 'Europe/Paris').toISOString()).toBe('2026-11-23T07:30:00.000Z');
    expect(localParts(new Date('2026-11-23T23:30:00.000Z'), 'Europe/Paris')).toMatchObject({ date: '2026-11-24', minutes: 30 });
    expect(() => parseHm('25:00')).toThrow();
  });
});

describe('cahier de textes — validation de la direction avant publication', () => {
  it('validation activée : « envoyer » donne « à valider », jamais publié directement', () => {
    expect(decideEntryStatus({ action: 'submit', previous: null, validationRequired: true, previousModified: false }))
      .toEqual({ status: 'submitted', modifiedAfterPublication: false });
    expect(decideEntryStatus({ action: 'submit', previous: 'draft', validationRequired: true, previousModified: false }).status).toBe('submitted');
  });

  it('validation désactivée : publication automatique à l’enregistrement', () => {
    expect(decideEntryStatus({ action: 'submit', previous: null, validationRequired: false, previousModified: false }).status).toBe('published');
  });

  it('brouillon : reste brouillon ; une séance envoyée peut repasser en brouillon', () => {
    expect(decideEntryStatus({ action: 'draft', previous: null, validationRequired: true, previousModified: false }).status).toBe('draft');
    expect(decideEntryStatus({ action: 'draft', previous: 'submitted', validationRequired: true, previousModified: false }).status).toBe('draft');
  });

  it('modification après publication : reste publiée, « Modifiée » si la validation est requise', () => {
    expect(decideEntryStatus({ action: 'submit', previous: 'published', validationRequired: true, previousModified: false }))
      .toEqual({ status: 'published', modifiedAfterPublication: true });
    expect(decideEntryStatus({ action: 'submit', previous: 'published', validationRequired: false, previousModified: false }))
      .toEqual({ status: 'published', modifiedAfterPublication: false });
    expect(() => decideEntryStatus({ action: 'draft', previous: 'published', validationRequired: true, previousModified: false }))
      .toThrow(/publiée/);
  });
});

describe('cahier de textes — prochain cours et rappels', () => {
  it('prochain cours = prochain jour de l’EDT de ce couple classe/matière', () => {
    // 2026-11-27 = vendredi ; cours le mardi (2) et le jeudi (4).
    expect(nextCourseDate('2026-11-27', [2, 4])).toBe('2026-12-01');
    expect(nextCourseDate('2026-11-27', [])).toBeNull();
  });

  it('variables {matière}, {classe}, {date} remplies par professeur', () => {
    const template = 'Séance de {matière} en {classe} du {date}.';
    expect(renderReminderMessage(template, [{ subjectName: 'Mathématiques', className: '4ème A', sessionDate: '2026-11-23' }]))
      .toBe('Séance de Mathématiques en 4ème A du lun. 23 nov..');
    expect(renderReminderMessage(template, [
      { subjectName: 'Mathématiques', className: '6ème A', sessionDate: '2026-11-24' },
      { subjectName: 'Mathématiques', className: '4ème A', sessionDate: '2026-11-23' },
    ])).toBe('Séance de Mathématiques en 4ème A et 6ème A du lun. 23 nov. et mar. 24 nov..');
  });

  it('beaucoup de séances : {date} devient une période, {nombre} compte les séances', () => {
    const sessions = ['2026-09-21', '2026-09-22', '2026-09-23', '2026-09-29'].map((sessionDate) => ({ subjectName: 'SVT', className: '3ème A', sessionDate }));
    expect(renderReminderMessage('{nombre} en {matière} ({classe}) {date}.', sessions))
      .toBe('4 séances en SVT (3ème A) du lun. 21 sept. au mar. 29 sept..');
  });

  it('rappel automatique : nombre de séances et liste abrégée', () => {
    const sessions = Array.from({ length: 7 }, (_, index) => ({ subjectName: 'SVT', className: `${index + 1}e`, sessionDate: '2026-11-23' }));
    const message = renderAutomaticReminder(sessions);
    expect(message).toMatch(/^Rappel automatique : 7 séances à renseigner/);
    expect(message).toMatch(/et 2 autres\.$/);
  });
});
