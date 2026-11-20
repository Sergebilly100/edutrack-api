import { describe, expect, it, vi } from 'vitest';

// Garde-fous repérables : chaque guard renvoie une fonction marquée, pour savoir lequel protège la route.
vi.mock('../../src/shared/middleware/auth.middleware.js', () => {
  const marked = (name: string) => Object.assign(async () => undefined, { guard: name });
  return {
    authenticateRequest: marked('authenticate'),
    requireTeacher: marked('teacher'),
    requireDirector: marked('director'),
    requireTeacherOrDirector: marked('teacher-or-director'),
    requireDirectorOrSecretary: marked('director-or-secretary'),
    requirePermission: (permission: string) => Object.assign(async () => undefined, { guard: `permission:${permission}` }),
  };
});
vi.mock('../../src/shared/database/db.js', () => ({ withTenantSchema: vi.fn() }));

import attendanceController from '../../src/modules/attendance/attendance.controller.js';

type Recorded = { method: string; path: string; guard: string };

const collectRoutes = async (): Promise<Recorded[]> => {
  const routes: Recorded[] = [];
  const record = (method: string) => (path: string, optionsOrHandler: unknown) => {
    const options = typeof optionsOrHandler === 'object' && optionsOrHandler !== null ? (optionsOrHandler as { preHandler?: unknown }) : {};
    const preHandler = Array.isArray(options.preHandler) ? options.preHandler[0] : options.preHandler;
    routes.push({ method, path, guard: (preHandler as { guard?: string } | undefined)?.guard ?? 'aucun' });
  };
  const app = new Proxy({} as Record<string, unknown>, {
    get: (_target, key: string) => (['get', 'post', 'put', 'patch', 'delete'].includes(key) ? record(key) : () => undefined),
  });
  await attendanceController(app as never);
  return routes;
};

describe('présences du tableau de bord : la permission « Voir les présences » suffit (règle Q8)', () => {
  it.each(['/api/v1/attendance/today', '/api/v1/attendance/history'])(
    '%s est ouverte aux détenteurs de attendance.view (et non réservée au rôle directeur)',
    async (path) => {
      const route = (await collectRoutes()).find((candidate) => candidate.method === 'get' && candidate.path === path);
      expect(route, `route ${path} introuvable`).toBeDefined();
      expect(route!.guard).toBe('permission:attendance.view');
    }
  );
});
