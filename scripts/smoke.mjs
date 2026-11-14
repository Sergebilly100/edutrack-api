#!/usr/bin/env node
/**
 * Audit T12 (C8) : vérification rapide après déploiement (smoke test).
 *
 * Sans dépendance (Node ≥ 18). Lecture seule par défaut ; le pointage n'est
 * tenté que sur une école de démonstration, explicitement autorisée.
 *
 *   SMOKE_API_ORIGIN=https://app.exemple.ci \
 *   SMOKE_TENANT_SUBDOMAIN=demo-recette \
 *   SMOKE_DIRECTOR_ID=2250700000000 SMOKE_DIRECTOR_PASSWORD=... \
 *   SMOKE_TEACHER_ID=prof.demo SMOKE_TEACHER_PASSWORD=... \
 *   node scripts/smoke.mjs
 *
 * Variables :
 *   SMOKE_API_ORIGIN         origine qui sert /health, /ready et /api/v1 (obligatoire)
 *   SMOKE_TENANT_SUBDOMAIN   sous-domaine de l'école (ou SMOKE_TENANT_SCHEMA)
 *   SMOKE_DIRECTOR_ID/_PASSWORD, SMOKE_TEACHER_ID/_PASSWORD  comptes de recette (facultatifs)
 *   SMOKE_CHECKIN=1          tente le pointage du professeur sur un cours en cours
 *   SMOKE_CHECKIN_TENANT     doit répéter exactement le sous-domaine/schéma : garde-fou contre
 *                            une écriture involontaire sur une vraie école
 *   SMOKE_TIMEOUT_MS         délai par appel (défaut 10000)
 *
 * Sortie : une ligne par vérification, code 0 si tout est vert, 1 sinon.
 * Aucun jeton ni mot de passe n'est jamais affiché.
 */

const env = process.env;
const origin = (env.SMOKE_API_ORIGIN ?? '').replace(/\/+$/, '');
const tenant = env.SMOKE_TENANT_SUBDOMAIN?.trim() || env.SMOKE_TENANT_SCHEMA?.trim() || '';
const tenantHeaders = env.SMOKE_TENANT_SUBDOMAIN?.trim()
  ? { 'x-tenant-subdomain': env.SMOKE_TENANT_SUBDOMAIN.trim() }
  : env.SMOKE_TENANT_SCHEMA?.trim() ? { 'x-tenant-schema': env.SMOKE_TENANT_SCHEMA.trim() } : {};
const timeoutMs = Number(env.SMOKE_TIMEOUT_MS ?? 10_000);

const results = [];
const report = (ok, label, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'OK    ' : 'ÉCHEC '} ${label}${detail ? ` - ${detail}` : ''}`);
};
const skip = (label, reason) => console.log(`IGNORÉ ${label} - ${reason}`);

const call = async (path, { method = 'GET', token, body, headers = {} } = {}) => {
  const started = Date.now();
  try {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* réponse non JSON */ }
    return { status: response.status, json, ms: Date.now() - started };
  } catch (error) {
    return { status: 0, json: null, ms: Date.now() - started, error: error?.name === 'TimeoutError' ? `délai de ${timeoutMs} ms dépassé` : String(error?.message ?? error) };
  }
};
const describe = (result) => result.status === 0
  ? result.error
  : `HTTP ${result.status}${result.json?.code ? ` ${result.json.code}` : ''} en ${result.ms} ms`;

const login = async (role, identifier, password) => {
  if (!identifier || !password) {
    skip(`connexion ${role}`, 'identifiants non fournis');
    return null;
  }
  const result = await call('/api/v1/auth/login/teacher', {
    method: 'POST', headers: tenantHeaders, body: { identifier, password },
  });
  const token = result.json?.accessToken;
  report(result.status === 200 && typeof token === 'string', `connexion ${role}`, describe(result));
  if (!token) return null;
  if (result.json?.user?.mustChangePassword) {
    console.log(`       ${role} : changement de mot de passe exigé au premier accès (compte de recette à finaliser).`);
  }
  const me = await call('/api/v1/auth/me', { token });
  report(me.status === 200, `profil ${role} (/auth/me)`, describe(me));
  return token;
};

const main = async () => {
  if (!origin) {
    console.error('SMOKE_API_ORIGIN est obligatoire (ex. https://app.exemple.ci).');
    process.exit(2);
  }
  console.log(`Smoke IvoirEdu sur ${origin}${tenant ? ` (école ${tenant})` : ''}`);

  const health = await call('/health');
  report(health.status === 200 && health.json?.status === 'ok', 'API vivante (/health)', describe(health));

  const ready = await call('/ready');
  report(ready.status === 200 && ready.json?.status === 'ready', 'API prête (/ready : base, Redis, workers)', describe(ready));
  if (ready.json?.checks) {
    const { db, redis, workers, role } = ready.json.checks;
    console.log(`       base=${db} redis=${redis} workers=${workers} rôle=${role}`);
  }
  for (const item of ready.json?.degraded ?? []) {
    console.log(`       fonction en veille : ${item.feature} (variables manquantes : ${(item.variables ?? []).join(', ')})`);
  }

  if (!tenant) {
    skip('connexions et emploi du temps', 'SMOKE_TENANT_SUBDOMAIN ou SMOKE_TENANT_SCHEMA non fourni');
  } else {
    const directorToken = await login('direction', env.SMOKE_DIRECTOR_ID, env.SMOKE_DIRECTOR_PASSWORD);
    if (directorToken) {
      const info = await call('/api/v1/school/info', { token: directorToken });
      report(info.status === 200, 'informations de l’école', describe(info));
    }

    const teacherToken = await login('professeur', env.SMOKE_TEACHER_ID, env.SMOKE_TEACHER_PASSWORD);
    if (teacherToken) {
      const today = await call('/api/v1/schedule/teacher/me', { token: teacherToken });
      const schedules = Array.isArray(today.json?.schedules) ? today.json.schedules : null;
      report(today.status === 200 && schedules !== null, 'emploi du temps du jour du professeur',
        today.status === 200 && schedules ? `${schedules.length} cours le ${today.json.date} (${today.ms} ms)` : describe(today));

      if (env.SMOKE_CHECKIN !== '1') {
        skip('pointage', 'SMOKE_CHECKIN=1 non demandé (lecture seule)');
      } else if (env.SMOKE_CHECKIN_TENANT !== tenant) {
        report(false, 'pointage', 'refusé : SMOKE_CHECKIN_TENANT doit répéter le nom de l’école de démonstration');
      } else if (schedules) {
        const now = new Date();
        const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
        const toMinutes = (value) => {
          const [hours, mins] = String(value ?? '').split(':').map(Number);
          return hours * 60 + mins;
        };
        // Heures de l'école (Côte d'Ivoire : UTC+0), portées par le créneau horaire du cours.
        const start = (slot) => toMinutes(slot.timeSlot?.startTime ?? slot.startTime);
        const end = (slot) => toMinutes(slot.timeSlot?.endTime ?? slot.endTime);
        const ongoing = schedules.find((slot) => minutes >= start(slot) - 10 && minutes <= end(slot));
        if (!ongoing) {
          skip('pointage', 'aucun cours en cours pour ce professeur à cette heure');
        } else {
          const checkIn = await call('/api/v1/attendance/check-in', {
            method: 'POST', token: teacherToken,
            body: { schedule_id: ongoing.id, client_timestamp: now.toISOString() },
          });
          // 409 « déjà pointé » prouve aussi que la chaîne fonctionne (smoke rejoué).
          report(checkIn.status === 200 || checkIn.status === 201 || checkIn.status === 409, 'pointage du professeur', describe(checkIn));
        }
      }
    }
  }

  const failed = results.filter((ok) => !ok).length;
  console.log(failed === 0 ? `\nTout est vert (${results.length} vérifications).` : `\n${failed} échec(s) sur ${results.length} vérifications.`);
  process.exit(failed === 0 ? 0 : 1);
};

await main();
