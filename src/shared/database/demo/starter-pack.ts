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

/** Écrit les deux fichiers dans `.tmp/demos/starter-pack/` (ignoré par Git) et retourne leurs chemins. */
export async function writeStarterPack(directory = resolve('.tmp/demos/starter-pack')) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const pack = buildStarterPack();
  const files = { teachers: resolve(directory, '1-professeurs.xlsx'), students: resolve(directory, '2-eleves-an-dernier.xlsx') };
  await writeSheets(files.teachers, { Professeurs: pack.teachers }, TEACHER_HEADERS);
  await writeSheets(files.students, pack.students, STUDENT_HEADERS);
  return files;
}
