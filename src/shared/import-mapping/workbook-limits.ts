/**
 * Plafonds des classeurs importés (audit T6, F-T6-01).
 *
 * La limite de 10 Mo porte sur la taille COMPRESSÉE : un classeur de 7,7 Mo
 * très répétitif se décompresse en 116 Mo / 300 000 lignes, que
 * `workbook.xlsx.load` charge entièrement en mémoire (1,7 Go mesuré) ou traite
 * pendant des minutes, en bloquant l'API de toutes les écoles.
 *
 * Deux contrôles :
 * 1. AVANT tout chargement : la taille décompressée totale, lue dans le
 *    répertoire central du ZIP (quelques octets, rien n'est décompressé).
 *    La lecture en flux d'ExcelJS n'est pas utilisable ici : elle échoue sur
 *    les classeurs écrits de façon standard (chaînes partagées).
 * 2. APRÈS chargement (mémoire alors bornée par le contrôle 1) : le nombre de
 *    lignes de données, avant tout traitement ligne par ligne.
 */
const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** Taille décompressée maximale (un vrai classeur de 20 000 lignes ≈ 7 Mo). */
export const MAX_IMPORT_UNCOMPRESSED_BYTES = parsePositiveInt(
  process.env.IMPORT_MAX_UNCOMPRESSED_BYTES,
  16 * 1024 * 1024
);
/** Lignes de données, toutes feuilles confondues (une grande école : ≈ 5 000 élèves). */
export const MAX_IMPORT_ROWS = parsePositiveInt(process.env.IMPORT_MAX_ROWS, 20_000);

export type WorkbookLimitCode = 'IMPORT_TOO_LARGE_UNCOMPRESSED' | 'IMPORT_TOO_MANY_ROWS';

export class WorkbookLimitError extends Error {
  constructor(
    message: string,
    public readonly code: WorkbookLimitCode,
    public readonly statusCode = 400
  ) {
    super(message);
    this.name = 'WorkbookLimitError';
  }
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_ENTRY_SIGNATURE = 0x02014b50;
const ZIP64_MARKER = 0xffffffff;

const tooLarge = (): WorkbookLimitError =>
  new WorkbookLimitError(
    'Le fichier est trop volumineux une fois décompressé. Découpez-le ou utilisez le modèle d\'import fourni.',
    'IMPORT_TOO_LARGE_UNCOMPRESSED'
  );

/**
 * Somme des tailles décompressées déclarées dans le répertoire central du ZIP.
 * Renvoie null si le fichier n'est pas un ZIP lisible (la lecture normale
 * renverra alors son message d'erreur habituel).
 */
export const declaredUncompressedSize = (buffer: Buffer): number | null => {
  const minEocd = 22;
  if (buffer.length < minEocd) return null;
  const searchStart = Math.max(0, buffer.length - minEocd - 0xffff);
  let eocd = -1;
  for (let offset = buffer.length - minEocd; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) return null;

  const entries = buffer.readUInt16LE(eocd + 10);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  // ZIP64 : aucun vrai classeur d'import n'en a besoin.
  if (entries === 0xffff || directoryOffset === ZIP64_MARKER) return Number.POSITIVE_INFINITY;

  let total = 0;
  let offset = directoryOffset;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_ENTRY_SIGNATURE) return null;
    const uncompressed = buffer.readUInt32LE(offset + 24);
    if (uncompressed === ZIP64_MARKER) return Number.POSITIVE_INFINITY;
    total += uncompressed;
    offset += 46 + buffer.readUInt16LE(offset + 28) + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  return total;
};

/** Contrôle 1 : à appeler AVANT `workbook.xlsx.load`. */
export const assertWorkbookUncompressedSize = (
  buffer: Buffer,
  maxBytes = MAX_IMPORT_UNCOMPRESSED_BYTES
): void => {
  const size = declaredUncompressedSize(buffer);
  if (size !== null && size > maxBytes) throw tooLarge();
};

/** Contrôle 2 : à appeler après chargement, avant le traitement ligne par ligne. */
export const assertWorkbookRowCount = (dataRows: number, maxRows = MAX_IMPORT_ROWS): void => {
  if (dataRows > maxRows) {
    throw new WorkbookLimitError(
      `Le fichier contient trop de lignes (${dataRows.toLocaleString('fr-FR')}, maximum ${maxRows.toLocaleString('fr-FR')}). Découpez-le en plusieurs imports.`,
      'IMPORT_TOO_MANY_ROWS'
    );
  }
};
