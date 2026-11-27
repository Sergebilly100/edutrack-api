// Audit U8 : copie de archives/audit-prod/perf/seed-perf.mts, école volumineuse dans la base isolée 127.0.0.1:55440/edutrack_u8.
import argon2 from 'argon2';
import pg from 'pg';

const url = process.env.DATABASE_URL!;
if (!url.endsWith('127.0.0.1:55440/edutrack_u8')) throw new Error('refus : base non isolée (U8)');
const SCHEMA = process.env.PERF_SCHEMA ?? 'school_perf';
// Élèves par classe (défaut 40 : 1 600 élèves) ; l'exigence produit est 40 classes × 50 élèves ou plus.
const PER_CLASS = Number(process.env.PERF_PER_CLASS ?? 40);
const { createTenantSchema } = await import('../../src/shared/database/tenant-init.js');

const pool = new pg.Pool({ connectionString: url, max: 2 });
const q = async (text: string, values: unknown[] = []) => {
  const t0 = Date.now();
  const r = await pool.query(text, values);
  console.log(`${String(Date.now() - t0).padStart(6)} ms  ${text.trim().split('\n')[0].slice(0, 90)}`);
  return r;
};

await pool.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
await pool.query(`DELETE FROM public.tenants WHERE schema_name = $1`, [SCHEMA]);
const t0 = Date.now();
await createTenantSchema(SCHEMA);
console.log(`createTenantSchema: ${Date.now() - t0} ms`);
await q(`INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
         VALUES ('Perf T4', 'perf-t4', $1, 'pro', 'active', 500, true)`, [SCHEMA]);

const client = await pool.connect();
await client.query(`SET search_path TO "${SCHEMA}", public`);
const c = async (text: string, values: unknown[] = []) => {
  const t1 = Date.now();
  const r = await client.query(text, values);
  console.log(`${String(Date.now() - t1).padStart(6)} ms  ${text.trim().split('\n')[0].slice(0, 90)}  (${r.rowCount ?? ''})`);
  return r;
};
const hash = await argon2.hash('PerfAudit2026!');

await c(`INSERT INTO users (role, name, phone, email, password_hash, is_active) VALUES
  ('director','Directeur Perf','2250799000001','directeur.perf@audit.local',$1,true)`, [hash]);
await c(`UPDATE school_years SET status='closed' WHERE status='active'`);
await c(`INSERT INTO school_years (label, start_date, end_date, end_of_year_review_start_date, status)
         VALUES ('2025-2026 perf', '2025-11-03', '2026-12-31', '2026-12-01', 'active')`);
await c(`INSERT INTO levels (name, order_index, is_exam_class) SELECT 'Niveau ' || g, 100 + g, false FROM generate_series(1,8) g`);
await c(`INSERT INTO classes (name, level_id, school_year_id, is_active)
  SELECT 'Classe ' || l.order_index || '-' || g, l.id, (SELECT id FROM school_years WHERE status='active'), true
  FROM levels l CROSS JOIN generate_series(1,5) g WHERE l.order_index > 100`);
await c(`INSERT INTO students (class_id, first_name, last_name, matricule, parent_phone, is_active)
  SELECT c.id, 'Eleve' || g, 'Perf' || c.name, 'PERF-' || row_number() OVER (), '22507' || lpad((10000000 + row_number() OVER ())::text, 8, '0'), true
  FROM classes c CROSS JOIN generate_series(1,${PER_CLASS}) g WHERE c.name LIKE 'Classe %'`);
await c(`INSERT INTO enrollments (student_id, class_id, school_year_id, type, status)
  SELECT s.id, s.class_id, (SELECT id FROM school_years WHERE status='active'), 'new_registration', 'confirmed' FROM students s WHERE s.matricule LIKE 'PERF-%'`);
await c(`INSERT INTO tuition_plans (level_id, school_year_id, total_amount, currency)
  SELECT l.id, (SELECT id FROM school_years WHERE status='active'), 150000, 'FCFA' FROM levels l WHERE l.order_index > 100`);
await c(`INSERT INTO users (role, name, phone, email, password_hash, is_active)
  SELECT 'teacher', 'Prof Perf ' || g, '22505' || lpad(g::text, 8, '0'), 'prof' || g || '@audit.local', $1, true FROM generate_series(1,60) g`, [hash]);
await c(`INSERT INTO teachers (user_id, username, type, subjects, hourly_rate)
  SELECT u.id, 'perf.prof' || row_number() OVER (), 'vacataire', ARRAY['Mathématiques'], 3000 FROM users u WHERE u.email LIKE 'prof%@audit.local'`);
await c(`INSERT INTO rooms (name, qr_token, is_active) SELECT 'Salle P' || g, 'perf-qr-' || g, true FROM generate_series(1,40) g`);
await c(`INSERT INTO time_slots (label, start_time, end_time, sort_order)
  SELECT 'P' || g, make_time(6 + g, 0, 0), make_time(6 + g, 55, 0), 200 + g FROM generate_series(1,6) g`);
await c(`INSERT INTO schedule_periods (name, valid_from, valid_to, is_active) VALUES ('Période perf', '2025-11-03', '2026-12-31', true)`);
await c(`ALTER TABLE schedules DISABLE TRIGGER validate_schedule_subject_scope`);
await c(`INSERT INTO schedules (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, is_active)
  SELECT (SELECT id FROM schedule_periods WHERE name='Période perf'),
         (SELECT id FROM teachers ORDER BY username OFFSET ((cl.rn * 7 + ts.sort_order + d) % 60) LIMIT 1),
         cl.id,
         (SELECT id FROM rooms WHERE name = 'Salle P' || cl.rn),
         ts.id, d, 'Mathématiques', true
  FROM (SELECT id, row_number() OVER (ORDER BY name) rn FROM classes WHERE name LIKE 'Classe %') cl
  CROSS JOIN (SELECT id, sort_order FROM time_slots WHERE label LIKE 'P%' AND sort_order > 200) ts
  CROSS JOIN generate_series(1,5) d`);
await c(`ALTER TABLE schedules ENABLE TRIGGER validate_schedule_subject_scope`);
// ~ 1 an de cours : présences profs puis appel élèves (36 élèves présents, 4 absents par cours en moyenne).
await c(`INSERT INTO attendances_teacher (teacher_id, schedule_id, date, status, checked_in_at, late_minutes, validation_status, synced_at)
  SELECT s.teacher_id, s.id, d::date,
         (CASE WHEN random() < 0.05 THEN 'absent' WHEN random() < 0.1 THEN 'late' ELSE 'present' END)::attendance_teacher_status,
         d::date + ts.start_time + (random() * interval '20 minutes'), 0, 'not_required', d::date + ts.start_time
  FROM schedules s JOIN time_slots ts ON ts.id = s.time_slot_id
  CROSS JOIN generate_series(date '2025-11-10', date '2026-11-09', interval '1 day') d
  WHERE EXTRACT(ISODOW FROM d) = s.day_of_week AND s.subject = 'Mathématiques' AND ts.sort_order > 200`);
await c(`INSERT INTO attendances_student (student_id, schedule_id, date, status)
  SELECT st.id, at.schedule_id, at.date, (CASE WHEN random() < 0.1 THEN 'absent' ELSE 'present' END)::attendance_student_status
  FROM attendances_teacher at JOIN schedules s ON s.id = at.schedule_id JOIN students st ON st.class_id = s.class_id`);
await c(`INSERT INTO payments (student_id, school_year_id, amount, method, source, status, receipt_number, payment_date)
  SELECT s.id, (SELECT id FROM school_years WHERE status='active'), 50000, 'cash', 'cashier_manual', 'confirmed',
         'PERF-REC-' || row_number() OVER (), date '2025-11-10' + (g * 60)
  FROM students s CROSS JOIN generate_series(0,2) g WHERE s.matricule LIKE 'PERF-%'`);
await c(`INSERT INTO notifications_log (type, recipient_phone, message, status, provider_ref, related_id, sent_at, created_at, channel)
  SELECT 'student_absent_parent', '2250700000000', 'Absence perf', 'sent', 'perf-' || g, NULL, now() - (g || ' minutes')::interval, now() - (g || ' minutes')::interval, 'sms'
  FROM generate_series(1,150000) g`);
await c(`ANALYZE`);
const counts = await client.query(`SELECT
  (SELECT count(*) FROM students) students, (SELECT count(*) FROM schedules) schedules,
  (SELECT count(*) FROM attendances_teacher) att_teacher, (SELECT count(*) FROM attendances_student) att_student,
  (SELECT count(*) FROM payments) payments, (SELECT count(*) FROM notifications_log) notif,
  pg_size_pretty(pg_total_relation_size('attendances_student')) att_student_size`);
console.log(JSON.stringify(counts.rows[0]));
client.release();
await pool.end();
process.exit(0);
