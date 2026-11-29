import { describe, expect, it } from 'vitest';

import {
  computeSendAfter,
  deferQuietHours,
  isHomeworkUrgent,
  isQuietTime,
  nextDigestSlot,
  nextSchoolDay,
} from '../../src/shared/parent-feed/parent-feed-schedule.js';

const settings = {
  timezone: 'Africa/Abidjan',
  quietHoursStart: '20:00',
  quietHoursEnd: '07:00',
  digestTimes: ['12:30', '18:00'],
  evaluationGroupMinutes: 60,
};
const at = (iso: string) => new Date(`${iso}Z`);

describe('notifications parents — plage silencieuse 20:00 → 07:00 (heure de l’école)', () => {
  it('bornes : 20:00 et 06:59 silencieux, 07:00 et 19:59 non', () => {
    expect(isQuietTime(at('2026-11-23T20:00:00'), settings)).toBe(true);
    expect(isQuietTime(at('2026-11-24T06:59:00'), settings)).toBe(true);
    expect(isQuietTime(at('2026-11-24T07:00:00'), settings)).toBe(false);
    expect(isQuietTime(at('2026-11-23T19:59:00'), settings)).toBe(false);
  });

  it('retient jusqu’à 07:00 (même nuit, avant ou après minuit)', () => {
    expect(deferQuietHours(at('2026-11-23T21:15:00'), settings).toISOString()).toBe('2026-11-24T07:00:00.000Z');
    expect(deferQuietHours(at('2026-11-24T03:00:00'), settings).toISOString()).toBe('2026-11-24T07:00:00.000Z');
    expect(deferQuietHours(at('2026-11-24T10:00:00'), settings).toISOString()).toBe('2026-11-24T10:00:00.000Z');
  });

  it('respecte le fuseau de l’école', () => {
    const paris = { ...settings, timezone: 'Europe/Paris' };
    // 19:30 UTC = 20:30 à Paris (hiver) : silencieux ; reprise à 07:00 Paris = 06:00 UTC.
    expect(isQuietTime(at('2026-11-23T19:30:00'), paris)).toBe(true);
    expect(deferQuietHours(at('2026-11-23T19:30:00'), paris).toISOString()).toBe('2026-11-24T06:00:00.000Z');
  });
});

describe('notifications parents — résumés à 12:30 et 18:00', () => {
  it('prochain créneau du jour, puis 12:30 le lendemain après 18:00', () => {
    expect(nextDigestSlot(at('2026-11-23T08:00:00'), settings).toISOString()).toBe('2026-11-23T12:30:00.000Z');
    expect(nextDigestSlot(at('2026-11-23T12:30:00'), settings).toISOString()).toBe('2026-11-23T12:30:00.000Z');
    expect(nextDigestSlot(at('2026-11-23T13:00:00'), settings).toISOString()).toBe('2026-11-23T18:00:00.000Z');
    expect(nextDigestSlot(at('2026-11-23T18:01:00'), settings).toISOString()).toBe('2026-11-24T12:30:00.000Z');
  });

  it('notes et cahier attendent le résumé ; évaluations : fenêtre de 60 min', () => {
    const now = at('2026-11-23T09:10:00');
    expect(computeSendAfter({ type: 'notes.disponibles', now, immediate: false, settings }).toISOString()).toBe('2026-11-23T12:30:00.000Z');
    expect(computeSendAfter({ type: 'cahier.publie', now, immediate: false, settings }).toISOString()).toBe('2026-11-23T12:30:00.000Z');
    expect(computeSendAfter({ type: 'evaluation.planifiee', now, immediate: false, settings }).toISOString()).toBe('2026-11-23T10:10:00.000Z');
  });

  it('évaluation planifiée à 19:30 : la fenêtre tombe dans la nuit, envoi à 07:00', () => {
    expect(computeSendAfter({ type: 'evaluation.planifiee', now: at('2026-11-23T19:30:00'), immediate: false, settings }).toISOString())
      .toBe('2026-11-24T07:00:00.000Z');
  });
});

describe('notifications parents — devoir pour le prochain jour de cours', () => {
  it('le prochain jour de cours saute le dimanche', () => {
    expect(nextSchoolDay('2026-11-27')).toBe('2026-11-28'); // vendredi → samedi
    expect(nextSchoolDay('2026-11-28')).toBe('2026-11-30'); // samedi → lundi
  });

  it('urgent : échéance au plus tard le prochain jour de cours', () => {
    const now = at('2026-11-28T10:00:00'); // samedi
    expect(isHomeworkUrgent('2026-11-30', now, 'Africa/Abidjan')).toBe(true);
    expect(isHomeworkUrgent('2026-12-01', now, 'Africa/Abidjan')).toBe(false);
    expect(isHomeworkUrgent(null, now, 'Africa/Abidjan')).toBe(false);
  });

  it('urgent = tout de suite, mais jamais pendant la plage silencieuse', () => {
    expect(computeSendAfter({ type: 'cahier.publie', now: at('2026-11-23T15:00:00'), immediate: true, settings }).toISOString())
      .toBe('2026-11-23T15:00:00.000Z');
    expect(computeSendAfter({ type: 'cahier.publie', now: at('2026-11-23T21:00:00'), immediate: true, settings }).toISOString())
      .toBe('2026-11-24T07:00:00.000Z');
  });
});
