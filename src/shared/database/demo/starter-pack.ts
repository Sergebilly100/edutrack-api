import ExcelJS from 'exceljs';
import { chmod, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Fichiers d'import du scénario « démarrage » : une petite école fictive de Yamoussoukro (6 professeurs,
 * 36 élèves de l'an dernier). Personnes, numéros et adresses sont inventés (bloc 2250702…, @demo.example).
 * Colonnes identiques aux modèles de l'application (professeurs : import initial ; élèves : import historique
 * de profils, une feuille par ancienne classe). L'emploi du temps n'est pas fourni : l'import exige des affectations
 * de professeurs déjà faites, il se crée à la main pendant la démonstration.
 */
export const HISTORICAL_YEAR_LABEL = '2025-2026';
/** Ancienne classe → classe d'accueil dans la nouvelle année (à créer par le directeur). */
export const STARTER_CLASSES = [
  { previous: 'CM2 A', next: '6ème A' },
  { previous: '6ème B', next: '5ème A' },
  { previous: '5ème B', next: '4ème A' },
] as const;

const SURNAMES = ['Koné', 'Kouassi', 'N’Guessan', 'Traoré', 'Bamba', 'Coulibaly', 'Yao', 'Konan', 'Diabaté', 'Ouattara',
  'Soro', 'Aka', 'Kacou', 'Tano', 'Zadi', 'Gnahoré', 'Boni', 'Assi', 'Kouamé', 'Dosso', 'Sangaré', 'Doumbia'];
const GIRLS = ['Awa', 'Fatou', 'Mariam', 'Adjoua', 'Aya', 'Akissi', 'Aïcha', 'Nadège', 'Prisca', 'Rosine', 'Fanta', 'Eliane'];
const BOYS = ['Yao', 'Kouadio', 'Ibrahim', 'Serge', 'Cédric', 'Josué', 'Stéphane', 'Moussa', 'Franck', 'Kévin', 'Daniel', 'Abdoulaye'];
const PARENTS = ['Bakary', 'Salimata', 'Désiré', 'Hortense', 'Lassina', 'Brigitte', 'Ousmane', 'Clémentine', 'Gilbert', 'Mireille', 'Aboubacar', 'Henriette'];

const TEACHERS = [
  { last: 'Koffi', first: 'Eric', sex: 'M', type: 'vacataire', subject: 'Mathématiques', rate: 4500, salary: '' },
  { last: 'Coulibaly', first: 'Mariam', sex: 'F', type: 'permanent', subject: 'Français', rate: '', salary: 185000 },
  { last: 'Yao', first: 'Serge', sex: 'M', type: 'vacataire', subject: 'Anglais', rate: 4000, salary: '' },
  { last: 'Traoré', first: 'Aminata', sex: 'F', type: 'permanent', subject: 'Histoire-Géographie', rate: '', salary: 180000 },
  { last: 'Konan', first: 'Prisca', sex: 'F', type: 'vacataire', subject: 'SVT', rate: 4000, salary: '' },
  { last: 'Bamba', first: 'Grâce', sex: 'F', type: 'permanent', subject: 'Physique-Chimie', rate: '', salary: 190000 },
] as const;

export const STUDENT_HEADERS = ['Matricule', 'Prénom*', 'Nom*', 'Classe*', 'Date de naissance', 'Nom parent', 'Téléphone parent', 'Email parent',
  'Nom parent 2', 'Téléphone parent 2', 'Sexe', 'Nationalité', 'Lieu de naissance'] as const;
export const TEACHER_HEADERS = ['Matricule', 'Nom*', 'Prénom*', 'Type*', 'Téléphone', 'Email', 'Taux horaire FCFA', 'Salaire mensuel FCFA',
  'Date de naissance', 'Sexe', 'Nationalité', 'Lieu de naissance'] as const;

type Row = Record<string, string | number>;

const ascii = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z]/g, '').toLowerCase();

export function buildStarterPack() {
  const teachers: Row[] = TEACHERS.map((teacher, index) => ({
    'Matricule': `DEB-ENS-${String(index + 1).padStart(3, '0')}`, 'Nom*': teacher.last, 'Prénom*': teacher.first,
    'Type*': teacher.type, 'Téléphone': `2250702900${String(index + 1).padStart(3, '0')}`,
    'Email': `${ascii(teacher.first)}.${ascii(teacher.last)}@demo.example`,
    'Taux horaire FCFA': teacher.rate, 'Salaire mensuel FCFA': teacher.salary,
    'Date de naissance': `${1978 + index * 2}-0${(index % 9) + 1}-1${index}`, 'Sexe': teacher.sex, 'Nationalité': 'Ivoirienne', 'Lieu de naissance': 'Yamoussoukro',
  }));

  const students: Record<string, Row[]> = {};
  STARTER_CLASSES.forEach(({ previous }, classIndex) => {
    students[previous] = Array.from({ length: 12 }, (_, i) => {
      const girl = i % 2 === 0;
      const surname = SURNAMES[(classIndex * 7 + i) % SURNAMES.length]!;
      const birthYear = 2014 - classIndex;
      return {
        'Matricule': `DEB-${classIndex + 1}${String(i + 1).padStart(3, '0')}`,
        'Prénom*': (girl ? GIRLS : BOYS)[(classIndex * 5 + i) % 12]!, 'Nom*': surname, 'Classe*': '',
        'Date de naissance': `${birthYear}-${String(((i * 5 + classIndex * 3) % 12) + 1).padStart(2, '0')}-${String(((i * 7) % 27) + 1).padStart(2, '0')}`,
        'Nom parent': `${PARENTS[i % 12]} ${surname}`,
        'Téléphone parent': `2250702${String(classIndex + 1)}${String(i + 1).padStart(5, '0')}`,
        'Email parent': '', 'Nom parent 2': '', 'Téléphone parent 2': '',
        'Sexe': girl ? 'F' : 'M', 'Nationalité': 'Ivoirienne', 'Lieu de naissance': 'Yamoussoukro',
      };
    });
  });
  return { teachers, students };
}

async function writeSheets(file: string, sheets: Record<string, Row[]>, headers: readonly string[]) {
  const workbook = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) {
    const sheet = workbook.addWorksheet(name);
    sheet.addRow([...headers]);
    for (const row of rows) sheet.addRow(headers.map((header) => row[header] ?? ''));
  }
  await workbook.xlsx.writeFile(file);
}

export const SCHEDULE_HEADERS = ['Nom professeur*', 'Classe*', 'Matière*', 'Jour*', 'Créneau*', 'Salle', 'Bâtiment salle', 'Capacité salle'] as const;
export const PAYMENT_HEADERS = ['Matricule', 'Montant (FCFA)', 'Date', 'Référence reçu', 'Mode de paiement'] as const;
/** Créneaux du modèle d'import : « HH:MM - HH:MM ». */
export const SCHEDULE_SLOTS = ['07:30 - 08:25', '08:30 - 09:25', '09:40 - 10:35', '10:40 - 11:35'] as const;
const SCHEDULE_DAYS = ['Lundi', 'Mardi', 'Mercredi'] as const;
/** Une salle par classe d'accueil : aucun conflit de salle possible. */
const CLASS_ROOMS = [{ name: '6ème A', room: 'Salle A1' }, { name: '5ème A', room: 'Salle A2' }, { name: '4ème A', room: 'Salle B1' }] as const;

const isoDay = (offset: number, from = new Date()) => new Date(from.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
const frenchDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * Fichiers de cas d'usage pour la recette et la démonstration (en plus des deux fichiers du scénario) :
 * - élèves avec erreurs volontaires (aperçu et rejet) ;
 * - paiements de la caisse (lignes valides et refus attendus) ;
 * - emploi du temps complet, puis une version avec erreurs volontaires.
 * Les dates des paiements sont relatives au jour de génération (30 jours de rétrodatage au plus).
 */
export function buildExtraPack(today = new Date()) {
  const clean = Array.from({ length: 5 }, (_, i): Row => ({
    'Matricule': `NEW-6A-${String(i + 1).padStart(3, '0')}`, 'Prénom*': ['Josiane', 'Armand', 'Reine', 'Ismaël', 'Léa'][i]!,
    'Nom*': ['Gbané', 'Tiémoko', 'Ahoussi', 'Fofana', 'Yapi'][i]!, 'Classe*': '6ème A',
    'Date de naissance': `2014-0${i + 2}-1${i}`, 'Nom parent': `Parent ${['Gbané', 'Tiémoko', 'Ahoussi', 'Fofana', 'Yapi'][i]}`,
    'Téléphone parent': `2250702400${String(i + 1).padStart(3, '0')}`, 'Email parent': '', 'Nom parent 2': '', 'Téléphone parent 2': '',
    'Sexe': i % 2 === 0 ? 'F' : 'M', 'Nationalité': 'Ivoirienne', 'Lieu de naissance': 'Yamoussoukro',
  }));
  const withErrors: Row[] = [
    { ...clean[0]!, 'Matricule': 'ERR-001', 'Nom*': '' },
    { ...clean[1]!, 'Matricule': 'ERR-002', 'Prénom*': 'Date', 'Nom*': 'Impossible', 'Date de naissance': '2014-02-31' },
    { ...clean[2]!, 'Matricule': 'NEW-6A-001', 'Prénom*': 'Matricule', 'Nom*': 'EnDouble' },
    { ...clean[3]!, 'Matricule': 'ERR-004', 'Prénom*': 'Classe', 'Nom*': 'Inconnue', 'Classe*': '7ème Z' },
    { ...clean[4]!, 'Matricule': 'ERR-005', 'Prénom*': 'Telephone', 'Nom*': 'Court', 'Téléphone parent': '0702' },
  ];
  const students = { '6ème A': [...clean, ...withErrors] };

  const pay = (matricule: string, amount: number | string, date: string, reference: string, mode: string): Row =>
    ({ 'Matricule': matricule, 'Montant (FCFA)': amount, 'Date': date, 'Référence reçu': reference, 'Mode de paiement': mode });
  const payments: Row[] = [
    pay('DEB-1001', 75000, isoDay(-2, today), 'REC-DEMO-0001', 'Espèces'),
    pay('DEB-1002', 100000, isoDay(-2, today), 'OM-DEMO-884213', 'Orange Money'),
    pay('DEB-1003', 50000, isoDay(-1, today), 'VIR-DEMO-5521', 'Virement'),
    pay('DEB-1006', 40000, frenchDay(isoDay(-3, today)), 'MTN-DEMO-77120', 'MTN MoMo'),
    pay('DEB-1004', 25000, isoDay(-1, today), 'REC-DEMO-0001', 'Espèces'),
    pay('DEB-9999', 30000, isoDay(-1, today), 'REC-DEMO-0099', 'Espèces'),
    pay('DEB-1005', 5000000, isoDay(-1, today), 'REC-DEMO-0100', 'Espèces'),
    pay('DEB-1002', 'abc', isoDay(-1, today), 'REC-DEMO-0101', 'Espèces'),
    pay('DEB-1006', 10000, '31/02/2026', 'REC-DEMO-0102', 'Espèces'),
    pay('DEB-1012', 20000, isoDay(-1, today), 'REC-DEMO-0103', 'Espèces'),
  ];

  const scheduleRows: Row[] = [];
  CLASS_ROOMS.forEach(({ name, room }, classIndex) => {
    SCHEDULE_DAYS.forEach((day, dayIndex) => {
      SCHEDULE_SLOTS.forEach((slot, slotIndex) => {
        // (classe + jour + créneau) modulo 6 : trois classes ne partagent jamais le même professeur au même créneau.
        const teacher = TEACHERS[(classIndex + dayIndex + slotIndex) % TEACHERS.length]!;
        scheduleRows.push({ 'Nom professeur*': `${teacher.first} ${teacher.last}`, 'Classe*': name, 'Matière*': teacher.subject,
          'Jour*': day, 'Créneau*': slot, 'Salle': room, 'Bâtiment salle': classIndex < 2 ? 'Bâtiment A' : 'Bâtiment B', 'Capacité salle': 40 });
      });
    });
  });
  const scheduleErrors: Row[] = [
    { ...scheduleRows[0]!, 'Nom professeur*': 'Inconnu Professeur' },
    { ...scheduleRows[1]!, 'Créneau*': '9h - 10h' },
    { ...scheduleRows[2]!, 'Jour*': 'Dimanche' },
    { ...scheduleRows[3]!, 'Matière*': 'Maths' },
    { ...scheduleRows[4]!, 'Salle': '' },
    { ...scheduleRows[0]!, 'Nom professeur*': 'Prisca Konan', 'Matière*': 'SVT', 'Classe*': '5ème A', 'Salle': 'Salle A1' },
  ];
  return { students, payments, scheduleRows, scheduleErrors };
}

/** Écrit les fichiers dans `.tmp/demos/starter-pack/` (ignoré par Git) et retourne leurs chemins. */
export async function writeStarterPack(directory = resolve('.tmp/demos/starter-pack')) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const pack = buildStarterPack();
  const extra = buildExtraPack();
  const files = {
    teachers: resolve(directory, '1-professeurs.xlsx'), students: resolve(directory, '2-eleves-an-dernier.xlsx'),
    studentsWithErrors: resolve(directory, '3-eleves-nouveaux-avec-erreurs.xlsx'), payments: resolve(directory, '4-paiements-caisse.xlsx'),
    schedule: resolve(directory, '5-emploi-du-temps.xlsx'), scheduleWithErrors: resolve(directory, '6-emploi-du-temps-avec-erreurs.xlsx'),
  };
  await writeSheets(files.teachers, { Professeurs: pack.teachers }, TEACHER_HEADERS);
  await writeSheets(files.students, pack.students, STUDENT_HEADERS);
  await writeSheets(files.studentsWithErrors, extra.students, STUDENT_HEADERS);
  await writeSheets(files.payments, { Caisse: extra.payments }, PAYMENT_HEADERS);
  await writeSheets(files.schedule, { EDT: extra.scheduleRows }, SCHEDULE_HEADERS);
  await writeSheets(files.scheduleWithErrors, { EDT: extra.scheduleErrors }, SCHEDULE_HEADERS);
  return files;
}
