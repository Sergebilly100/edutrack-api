#!/usr/bin/env node
/**
 * Génère templates/schedule.xlsx : modèle d'import de l'emploi du temps.
 *
 *   node scripts/generate-schedule-template.mjs
 *
 * Contrat avec l'import (import.service.ts, validateSchedule) :
 *  - le parseur ne lit que la PREMIÈRE feuille (« EDT ») ; la feuille « INSTRUCTIONS » est donc ignorée ;
 *  - les en-têtes de la ligne 1 doivent rester identiques à ceux de SCHEDULE_HEADERS (+ 2 colonnes salle facultatives) ;
 *  - la feuille EDT ne contient AUCUNE ligne d'exemple : un exemple oublié serait importé comme un vrai cours.
 *    Les exemples vivent dans la feuille INSTRUCTIONS.
 * Le test tests/unit/import.templates-packaging.test.ts vérifie ce contrat.
 */
import path from 'node:path';
import ExcelJS from 'exceljs';

const OUTPUT = path.resolve(process.cwd(), 'templates', 'schedule.xlsx');

const REQUIRED_FILL = 'FF1D4ED8';
const OPTIONAL_FILL = 'FF64748B';
const SECTION_FILL = 'FFE2E8F0';
const DAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
const LAST_DATA_ROW = 2000;

/** En-têtes EXACTS attendus par l'import. `required` : colonne à remplir pour chaque cours. */
const COLUMNS = [
  { header: 'Nom professeur*', required: true, width: 28, help: "Nom complet du professeur, tel qu'il apparaît dans la liste des professeurs.", example: 'Jean Traore',
    note: "Obligatoire. Nom complet du professeur, déjà enregistré dans IvoirEdu. Majuscules et accents sans importance." },
  { header: 'Classe*', required: true, width: 14, help: 'Nom exact de la classe, déjà créée pour l’année scolaire active.', example: '3ème A',
    note: 'Obligatoire. Nom exact de la classe, par exemple 3ème A.' },
  { header: 'Matière*', required: true, width: 22, help: 'Libellé officiel de la matière (pas son abréviation). Le professeur doit être affecté à cette matière dans cette classe.', example: 'Mathématiques',
    note: "Obligatoire. Libellé officiel de la matière, pas l'abréviation." },
  { header: 'Jour*', required: true, width: 14, help: `${DAYS.join(', ')}.`, example: 'Lundi',
    note: 'Obligatoire. Choisissez dans la liste : Lundi à Samedi.' },
  { header: 'Créneau*', required: true, width: 18, help: 'Heure de début - heure de fin au format HH:MM, séparées par un tiret. Toute minute valide est acceptée.', example: '07:15 - 08:05',
    note: 'Obligatoire. Format HH:MM - HH:MM, par exemple 07:15 - 08:05.' },
  { header: 'Salle', required: true, width: 16, help: "Nom de la salle. Elle est créée automatiquement si elle n'existe pas encore.", example: 'Salle A1',
    note: "Obligatoire (même sans astérisque). La salle est créée automatiquement si elle n'existe pas." },
  { header: 'Bâtiment salle', required: false, width: 16, help: 'Facultatif. Bâtiment de la salle.', example: 'Bloc A',
    note: 'Facultatif.' },
  { header: 'Capacité salle', required: false, width: 16, help: 'Facultatif. Nombre de places, entier positif.', example: '40',
    note: 'Facultatif. Nombre entier positif.' },
];

const EXAMPLES = [
  ['Jean Traore', '3ème A', 'Mathématiques', 'Lundi', '07:15 - 08:05', 'Salle A1', 'Bloc A', '40'],
  ['Jean Traore', '3ème A', 'Mathématiques', 'Mercredi', '08:05 - 08:55', 'Salle A1', '', ''],
  ['Awa Kone', '6ème B', 'Français', 'Mardi', '10:10 - 11:00', 'Salle B2', 'Bloc B', '35'],
  ['Awa Kone', '3ème A', 'Français', 'Vendredi', '07:15 - 08:05', 'Salle A1', '', ''],
];

const COMMON_ERRORS = [
  ['Professeur introuvable en base', "Vérifiez l'orthographe, ou ajoutez d'abord le professeur dans IvoirEdu."],
  ['Classe introuvable en base', "Écrivez le nom exact de la classe, ou créez-la d'abord."],
  ['Le professeur doit être affecté à cette matière dans cette classe', "Ajoutez l'affectation dans la fiche du professeur avant d'importer."],
  ['Utilisez le libellé officiel de la matière', "Remplacez l'abréviation (ex. Maths) par le libellé complet (ex. Mathématiques)."],
  ['Créneau invalide', 'Utilisez HH:MM - HH:MM, avec le début avant la fin (ex. 07:15 - 08:05).'],
  ['Salle requise', 'Renseignez la colonne Salle sur chaque ligne.'],
];

function buildScheduleSheet(workbook) {
  const sheet = workbook.addWorksheet('EDT', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = COLUMNS.map((column) => ({ header: column.header, key: column.header, width: column.width }));

  const headerRow = sheet.getRow(1);
  headerRow.height = 30;
  COLUMNS.forEach((column, index) => {
    const cell = headerRow.getCell(index + 1);
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 12 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: column.required ? REQUIRED_FILL : OPTIONAL_FILL } };
    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    cell.note = column.note;
  });

  // Le créneau reste du texte : Excel ne doit pas le convertir en heure.
  sheet.getColumn(5).numFmt = '@';

  sheet.dataValidations.add(`D2:D${LAST_DATA_ROW}`, {
    type: 'list',
    allowBlank: true,
    formulae: [`"${DAYS.join(',')}"`],
    showErrorMessage: true,
    errorStyle: 'stop',
    errorTitle: 'Jour invalide',
    error: 'Choisissez un jour de Lundi à Samedi.',
  });
  sheet.dataValidations.add(`H2:H${LAST_DATA_ROW}`, {
    type: 'whole',
    operator: 'greaterThanOrEqual',
    allowBlank: true,
    formulae: [0],
    showErrorMessage: true,
    errorStyle: 'stop',
    errorTitle: 'Capacité invalide',
    error: 'Saisissez un nombre entier positif.',
  });
}

function buildInstructionsSheet(workbook) {
  const sheet = workbook.addWorksheet('INSTRUCTIONS');
  // 6 colonnes alignées sur le tableau d'exemples ; les textes longs fusionnent plusieurs colonnes.
  const widths = [28, 12, 22, 14, 18, 16];
  sheet.columns = widths.map((width) => ({ width }));
  const LAST_COLUMN = widths.length;
  const spanWidth = (from, to) => widths.slice(from - 1, to).reduce((total, width) => total + width, 0);
  const wrap = { vertical: 'top', wrapText: true };
  let rowIndex = 1;

  /** Écrit une ligne dont chaque cellule peut fusionner plusieurs colonnes ; la hauteur suit le texte le plus long. */
  const spanRow = (cells, { bold = false, border = false, fill } = {}) => {
    let lines = 1;
    for (const { text, from, to = from } of cells) {
      if (to > from) sheet.mergeCells(rowIndex, from, rowIndex, to);
      const cell = sheet.getCell(rowIndex, from);
      cell.value = text;
      cell.alignment = wrap;
      cell.font = { bold };
      if (fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
      if (border) {
        for (let column = from; column <= to; column += 1) {
          sheet.getCell(rowIndex, column).border = { bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } };
        }
      }
      lines = Math.max(lines, Math.ceil(String(text).length / Math.max(1, spanWidth(from, to) * 0.95)));
    }
    sheet.getRow(rowIndex).height = Math.max(18, lines * 17);
    rowIndex += 1;
  };
  const title = (text) => {
    sheet.mergeCells(rowIndex, 1, rowIndex, LAST_COLUMN);
    const cell = sheet.getCell(rowIndex, 1);
    cell.value = text;
    cell.font = { bold: true, size: 14 };
    sheet.getRow(rowIndex).height = 24;
    rowIndex += 1;
  };
  const line = (text) => spanRow([{ text, from: 1, to: LAST_COLUMN }]);
  const section = (text) => {
    rowIndex += 1;
    spanRow([{ text, from: 1, to: LAST_COLUMN }], { bold: true, fill: SECTION_FILL });
  };

  title("Modèle d'import de l'emploi du temps");
  line('Une ligne de la feuille « EDT » = un cours : un professeur, une classe, une matière, un jour, un créneau et une salle.');

  section('Avant de commencer');
  line('1. Les professeurs, les classes et les matières doivent déjà exister dans IvoirEdu, et chaque professeur doit être affecté à ses matières dans ses classes (année scolaire active).');
  line("2. La période de validité (du lundi au dimanche) se choisit dans IvoirEdu au moment de l'import, pas dans ce fichier.");

  section('Remplir la feuille « EDT »');
  line("3. Ne renommez, ne supprimez et ne déplacez aucune colonne : un en-tête modifié bloque l'import.");
  line('4. Les colonnes à en-tête bleu sont à remplir sur chaque ligne ; les colonnes à en-tête gris sont facultatives.');
  line('5. La feuille « EDT » est volontairement vide : les exemples ci-dessous sont fictifs, ne les recopiez pas tels quels.');
  line("6. Enregistrez le fichier au format .xlsx, puis importez-le depuis la page Emploi du temps > Importer l'EDT.");

  section('Colonnes');
  spanRow([{ text: 'Colonne', from: 1 }, { text: 'À remplir', from: 2 }, { text: "Ce qu'il faut saisir", from: 3, to: 5 }, { text: 'Exemple', from: 6 }], { bold: true, border: true });
  for (const column of COLUMNS) {
    spanRow([{ text: column.header, from: 1 }, { text: column.required ? 'Oui' : 'Non', from: 2 }, { text: column.help, from: 3, to: 5 }, { text: column.example, from: 6 }], { border: true });
  }

  section('Exemple de lignes (fictives)');
  spanRow(COLUMNS.slice(0, 6).map((column, index) => ({ text: column.header, from: index + 1 })), { bold: true, border: true });
  for (const example of EXAMPLES) {
    spanRow(example.slice(0, 6).map((text, index) => ({ text, from: index + 1 })), { border: true });
  }

  section("Messages d'erreur fréquents");
  for (const [message, fix] of COMMON_ERRORS) line(`• ${message} : ${fix}`);
}

const workbook = new ExcelJS.Workbook();
workbook.creator = 'IvoirEdu';
buildScheduleSheet(workbook);
buildInstructionsSheet(workbook);
await workbook.xlsx.writeFile(OUTPUT);
console.log(`Modèle écrit : ${path.relative(process.cwd(), OUTPUT)}`);
