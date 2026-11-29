import { describe, expect, it } from 'vitest';

import { groupDueEvents, planChildDeliveries } from '../../src/modules/parent-feed/parent-feed.service.js';
import { renderDailySummary, renderParentFeedNotification } from '../../src/shared/parent-feed/parent-feed-messages.js';
import { parentFeedDedupKey } from '../../src/shared/parent-feed/parent-feed-outbox.js';
import type { DueEventRow } from '../../src/modules/parent-feed/parent-feed.repository.js';

const event = (id: string, type: DueEventRow['type'], parentId = 'p1', studentId = 's1'): DueEventRow => ({
  id, type, item_id: `item-${id}`, parent_id: parentId, student_id: studentId,
  payload: { subjectName: 'Mathématiques', date: '2026-11-30' }, send_after: '2026-11-23T12:30:00Z',
});

describe('notifications parents — regroupement', () => {
  it('par parent, par enfant et par type', () => {
    const groups = groupDueEvents([
      event('1', 'notes.disponibles'), event('2', 'notes.disponibles'), event('3', 'cahier.publie'),
      event('4', 'notes.disponibles', 'p1', 's2'), event('5', 'notes.disponibles', 'p2', 's1'),
    ]);
    expect(groups.map((group) => [group.parentId, group.studentId, group.type, group.events.length])).toEqual([
      ['p1', 's1', 'notes.disponibles', 2], ['p1', 's1', 'cahier.publie', 1],
      ['p1', 's2', 'notes.disponibles', 1], ['p2', 's1', 'notes.disponibles', 1],
    ]);
  });

  it('idempotence : une seule clé par (type, élément, parent, enfant)', () => {
    expect(parentFeedDedupKey('notes.disponibles', 'e1', 'p1', 's1')).toBe(parentFeedDedupKey('notes.disponibles', 'e1', 'p1', 's1'));
    expect(parentFeedDedupKey('notes.disponibles', 'e1', 'p1', 's1')).not.toBe(parentFeedDedupKey('notes.disponibles', 'e1', 'p1', 's2'));
  });
});

describe('notifications parents — plafond de 6 par enfant et par jour', () => {
  const groups = groupDueEvents([
    event('1', 'evaluation.planifiee'), event('2', 'notes.disponibles'), event('3', 'cahier.publie'),
  ]);

  it('sous le plafond : une notification par groupe', () => {
    expect(planChildDeliveries(groups, 6)).toEqual({ individual: groups, summary: [] });
    expect(planChildDeliveries(groups, 3).summary).toHaveLength(0);
  });

  it('au-delà : le reste part dans un « Résumé du jour »', () => {
    const plan = planChildDeliveries(groups, 2);
    expect(plan.individual).toHaveLength(1);
    expect(plan.summary).toHaveLength(2);
  });

  it('plafond déjà atteint : tout part dans le résumé', () => {
    expect(planChildDeliveries(groups, 0)).toEqual({ individual: [], summary: groups });
    expect(planChildDeliveries(groups, -2).individual).toHaveLength(0);
  });
});

describe('notifications parents — textes (aucune valeur de note)', () => {
  it('évaluation prévue puis déplacée', () => {
    expect(renderParentFeedNotification('evaluation.planifiee', [{ subjectName: 'Anglais', date: '2026-11-30' }]).title)
      .toBe('Évaluation prévue · Anglais · lun. 30 nov.');
    expect(renderParentFeedNotification('evaluation.planifiee', [{ subjectName: 'Anglais', date: '2026-12-02', moved: true }]).title)
      .toBe('Évaluation déplacée · Anglais · mer. 2 déc.');
    expect(renderParentFeedNotification('evaluation.planifiee', [
      { subjectName: 'Anglais', date: '2026-11-30' }, { subjectName: 'SVT', date: '2026-12-01' }, { subjectName: 'SVT', date: '2026-12-02' },
    ]).title).toBe('3 évaluations prévues');
  });

  it('notes : la matière seulement, jamais la note', () => {
    const single = renderParentFeedNotification('notes.disponibles', [{ subjectName: 'Physique-Chimie' }]);
    expect(single.title).toBe('Nouvelle note disponible · Physique-Chimie');
    expect(`${single.title} ${single.body}`).not.toMatch(/\d+\s*\/\s*20|\d+[,.]\d/);
    expect(renderParentFeedNotification('notes.disponibles', [{ subjectName: 'A' }, { subjectName: 'B' }]).title).toBe('2 nouvelles notes disponibles');
  });

  it('cahier : séance, devoir, devoir mis à jour, résumé', () => {
    expect(renderParentFeedNotification('cahier.publie', [{ subjectName: 'SVT', homeworkDueDate: '2026-11-30' }]))
      .toMatchObject({ title: 'Cahier de textes · SVT', body: 'Devoir pour lun. 30 nov..' });
    expect(renderParentFeedNotification('cahier.publie', [{ subjectName: 'SVT', homeworkDueDate: '2026-12-01', homeworkUpdated: true }]).title)
      .toBe('Devoir mis à jour · SVT');
    expect(renderParentFeedNotification('cahier.publie', [
      { subjectName: 'SVT', homeworkDueDate: '2026-11-30' }, { subjectName: 'Anglais', homeworkDueDate: '2026-12-01' }, { subjectName: 'Français' },
    ]).title).toBe('3 séances publiées · 2 devoirs à faire');
    expect(renderDailySummary({ 'notes.disponibles': 2, 'cahier.publie': 1 })).toMatchObject({
      title: 'Résumé du jour', body: '2 nouvelles notes · 1 séance publiée',
    });
  });
});
