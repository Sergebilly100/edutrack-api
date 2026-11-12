// Audit T8 : écoles de charge dans la base ISOLÉE (127.0.0.1:5544/edutrack_load).
// Par école : 1 directeur, 30 professeurs, 30 classes de 40 élèves (inscrits, téléphone parent),
// 30 salles (QR de 64 caractères), un cours par professeur qui a lieu MAINTENANT (créneau
// commencé il y a 5 min, durée SLOT_MIN), 50 comptes parents reliés à un élève.
// Écrit le manifeste (identifiants, ids) dans $LOAD_MANIFEST pour le lanceur de charge.
// Usage : source scripts/audit/load/load-env.sh && SCHOOLS=10 LOAD_MANIFEST=... npx tsx scripts/audit/load/seed-load.mts
import { writeFileSync } from 'node:fs';

import argon2 from 'argon2';
import pg from 'pg';

const url = process.env.DATABASE_URL ?? '';
if (!url.endsWith('127.0.0.1:5544/edutrack_load')) throw new Error('refus : base non isolée');
const SCHOOLS = Number(process.env.SCHOOLS ?? 10);
const TEACHERS = Number(process.env.TEACHERS ?? 30);
const STUDENTS_PER_CLASS = Number(process.env.STUDENTS_PER_CLASS ?? 40);
const PARENTS = Number(process.env.PARENTS ?? 50);
const PASSWORD = 'LoadT8!2026';
const manifestPath = process.env.LOAD_MANIFEST ?? 'load-manifest.json';

const { createTenantSchema } = await import('../../../src/shared/database/tenant-init.js');
const pool = new pg.Pool({ connectionString: url, max: 2 });
const hash = await argon2.hash(PASSWORD);

const now = new Date();
const today = now.toISOString().slice(0, 10);
const isoDow = ((now.getUTCDay() + 6) % 7) + 1;
const slotStart = new Date(now.getTime() - 5 * 60_000);
const hhmm = (date: Date) => date.toISOString().slice(11, 16);
const slotEnd = new Date(slotStart.getTime() + Number(process.env.SLOT_MIN ?? 60) * 60_000);

type TeacherEntry = { phone: string; scheduleId: string; qrToken: string; studentIds: string[] };
const manifest: {
  password: string; date: string; schools: Array<{
    schema: string; tenantId: string; directorPhone: string; teachers: TeacherEntry[];
    parents: Array<{ phone: string; studentId: string }>;
  }>;
} = { password: PASSWORD, date: today, schools: [] };

for (let index = 1; index <= SCHOOLS; index += 1) {
  const ss = String(index).padStart(2, '0');
  const schema = `school_load_${ss}`;
  await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await pool.query(`DELETE FROM public.tenants WHERE schema_name = $1`, [schema]);
  const t0 = Date.now();
  await createTenantSchema(schema);
  const tenant = await pool.query<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, max_admin_positions, onboarding_completed)
     VALUES ($1, $2, $3, 'establishment', 'active', 500, 20, true) RETURNING id::text`,
    [`Charge ${ss}`, `load-${ss}`, schema]
  );
  // Portail parent gratuit activé (sinon PARENT_PORTAL_ACCESS_DENIED).
  await pool.query(
    `INSERT INTO public.school_sms_features (tenant_id, is_enabled, commission_pct, sms_cap_per_student, monetize_parent_alerts, updated_at)
     VALUES ($1::uuid, true, 0, 60, false, now())
     ON CONFLICT (tenant_id) DO UPDATE SET is_enabled = true, monetize_parent_alerts = false`, [tenant.rows[0]!.id]
  );
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${schema}", public`);
    await client.query('BEGIN');
    const directorPhone = `22508${ss}000000`;
    await client.query(
      `INSERT INTO users (role, name, phone, email, password_hash, is_active, must_change_password)
       VALUES ('director', $1, $2, $3, $4, true, false)`,
      [`Directeur Charge ${ss}`, directorPhone, `directeur.${ss}@load.local`, hash]
    );
    await client.query(`UPDATE school_years SET status = 'closed' WHERE status = 'active'`);
    await client.query(
      `INSERT INTO school_years (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ('2026-2027 charge', $1::date - 60, $1::date + 240, $1::date + 200, 'active')`, [today]
    );
    await client.query(`INSERT INTO levels (name, order_index, is_exam_class) VALUES ('Niveau charge', 900, false)`);
    await client.query(
      `INSERT INTO classes (name, level_id, school_year_id, is_active)
       SELECT 'Classe ' || g, (SELECT id FROM levels WHERE order_index = 900), (SELECT id FROM school_years WHERE status = 'active'), true
       FROM generate_series(1, $1::int) g`, [TEACHERS]
    );
    await client.query(
      `INSERT INTO students (class_id, first_name, last_name, matricule, parent_phone, is_active)
       SELECT c.id, 'Eleve' || g, 'Charge' || replace(c.name, ' ', ''), 'LD${ss}-' || row_number() OVER (),
              '22507${ss}' || lpad((row_number() OVER ())::text, 6, '0'), true
       FROM classes c CROSS JOIN generate_series(1, $1::int) g`, [STUDENTS_PER_CLASS]
    );
    await client.query(
      `INSERT INTO enrollments (student_id, class_id, school_year_id, type, status)
       SELECT s.id, s.class_id, (SELECT id FROM school_years WHERE status = 'active'), 'new_registration', 'confirmed'
       FROM students s`
    );
    await client.query(
      `INSERT INTO tuition_plans (level_id, school_year_id, total_amount, currency)
       VALUES ((SELECT id FROM levels WHERE order_index = 900), (SELECT id FROM school_years WHERE status = 'active'), 150000, 'FCFA')`
    );
    await client.query(
      `INSERT INTO users (role, name, phone, email, password_hash, is_active, must_change_password)
       SELECT 'teacher', 'Prof Charge ' || g, '22506${ss}' || lpad(g::text, 6, '0'), 'prof' || g || '.${ss}@load.local', $1, true, false
       FROM generate_series(1, $2::int) g`, [hash, TEACHERS]
    );
    await client.query(
      `INSERT INTO teachers (user_id, username, type, subjects, hourly_rate)
       SELECT u.id, 'load.prof' || substring(u.phone from 8), 'vacataire', ARRAY['Mathématiques'], 3000
       FROM users u WHERE u.role = 'teacher'`
    );
    await client.query(
      `INSERT INTO rooms (name, qr_token, is_active)
       SELECT 'Salle charge ' || g, encode(sha256(('${schema}-room-' || g)::bytea), 'hex'), true FROM generate_series(1, $1::int) g`,
      [TEACHERS]
    );
    await client.query(
      `INSERT INTO time_slots (label, start_time, end_time, sort_order) VALUES ('Charge', $1::time, $2::time, 900)`,
      [hhmm(slotStart), hhmm(slotEnd)]
    );
    await client.query(
      `INSERT INTO schedule_periods (name, valid_from, valid_to, is_active) VALUES ('Période charge', $1::date - 30, $1::date + 200, true)`,
      [today]
    );
    await client.query(`ALTER TABLE schedules DISABLE TRIGGER validate_schedule_subject_scope`);
    await client.query(
      `INSERT INTO schedules (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, is_active)
       SELECT (SELECT id FROM schedule_periods WHERE name = 'Période charge'), t.id, c.id, r.id,
              (SELECT id FROM time_slots WHERE label = 'Charge'), $1::int, 'Mathématiques', true
       FROM (SELECT id, row_number() OVER (ORDER BY username) rn FROM teachers) t
       JOIN (SELECT id, row_number() OVER (ORDER BY id) rn FROM classes WHERE name LIKE 'Classe %') c ON c.rn = t.rn
       JOIN (SELECT id, row_number() OVER (ORDER BY name) rn FROM rooms WHERE name LIKE 'Salle charge %') r ON r.rn = t.rn`,
      [isoDow]
    );
    await client.query(`ALTER TABLE schedules ENABLE TRIGGER validate_schedule_subject_scope`);
    await client.query(
      `INSERT INTO parents (full_name, phone, password_hash, is_active, must_change_password)
       SELECT 'Parent ' || s.matricule, s.parent_phone, $1, true, false
       FROM (SELECT * FROM students ORDER BY matricule LIMIT $2) s`, [hash, PARENTS]
    );
    await client.query(
      `INSERT INTO parent_student_links (parent_id, student_id)
       SELECT p.id, s.id FROM parents p JOIN students s ON s.parent_phone = p.phone`
    );
    await client.query('COMMIT');

    const teachers = await client.query<{ phone: string; schedule_id: string; qr_token: string; student_ids: string[] }>(
      `SELECT u.phone, s.id::text AS schedule_id, r.qr_token,
              array_agg(st.id::text ORDER BY st.matricule) AS student_ids
       FROM schedules s
       JOIN teachers t ON t.id = s.teacher_id JOIN users u ON u.id = t.user_id
       JOIN rooms r ON r.id = s.room_id JOIN students st ON st.class_id = s.class_id
       GROUP BY u.phone, s.id, r.qr_token ORDER BY u.phone`
    );
    const parents = await client.query<{ phone: string; student_id: string }>(
      `SELECT p.phone, l.student_id::text FROM parents p JOIN parent_student_links l ON l.parent_id = p.id ORDER BY p.phone`
    );
    manifest.schools.push({
      schema, tenantId: tenant.rows[0]!.id, directorPhone,
      teachers: teachers.rows.map((row) => ({ phone: row.phone, scheduleId: row.schedule_id, qrToken: row.qr_token, studentIds: row.student_ids })),
      parents: parents.rows.map((row) => ({ phone: row.phone, studentId: row.student_id })),
    });
    console.log(`${schema} : ${Date.now() - t0} ms, ${teachers.rowCount} profs, ${parents.rowCount} parents`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

await pool.query('ANALYZE');
writeFileSync(manifestPath, JSON.stringify(manifest));
console.log(`manifeste : ${manifestPath} (créneau ${hhmm(slotStart)}-${hhmm(slotEnd)} UTC, jour ${isoDow})`);
await pool.end();
process.exit(0);
