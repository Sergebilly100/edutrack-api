/**
 * Plafonds des classeurs importés (audit T6, F-T6-01).
 *
 * La limite de 10 Mo porte sur la taille COMPRESSÉE : un classeur de 7,7 Mo
 * très répétitif se décompresse en 116 Mo / 300 000 lignes, que
 * `workbook.xlsx.load` charge entièrement en mémoire (1,7 Go mesuré) ou traite
 * pendant des minutes, en bloquant l'API de toutes les écoles.
 *
 * Deux contrôles :
 * 1. AVANT tout chargement : la taille décompressée totale. D'abord celle DÉCLARÉE
 *    dans le répertoire central du ZIP (quelques octets, rien n'est décompressé),
 *    puis la taille RÉELLE (F2-U7-03) : un ZIP falsifié déclare 1 000 octets pour
 *    1,5 Go réels et contournait le plafond (JSZip décompresse tout avant de
 *    contrôler). Chaque entrée est donc décompressée avec un plafond de sortie
 *    (`maxOutputLength`) : la mémoire utilisée ne dépasse jamais le budget.
 *    La lecture en flux d'ExcelJS n'est pas utilisable ici : elle échoue sur
 *    les classeurs écrits de façon standard (chaînes partagées).
 * 2. APRÈS chargement (mémoire alors bornée par le contrôle 1) : le nombre de
 *    lignes de données, avant tout traitement ligne par ligne.
 */
import { inflateRawSync } from 'node:zlib';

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
const LOCAL_ENTRY_SIGNATURE = 0x04034b50;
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

/**
 * Taille décompressée RÉELLE, mesurée en décompressant chaque entrée avec un plafond de sortie : au plus
 * `maxBytes` octets sont produits au total, quoi que le ZIP déclare. Lève `tooLarge` au dépassement.
 * Un ZIP illisible (en-tête hors fichier, flux corrompu) est laissé à la lecture normale, qui renvoie son message habituel.
 */
const assertActualUncompressedSize = (buffer: Buffer, maxBytes: number): void => {
  const minEocd = 22;
  if (buffer.length < minEocd) return;
  const searchStart = Math.max(0, buffer.length - minEocd - 0xffff);
  let eocd = -1;
  for (let offset = buffer.length - minEocd; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) return;

  const entries = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  let remaining = maxBytes;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_ENTRY_SIGNATURE) return;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const localOffset = buffer.readUInt32LE(offset + 42);
    offset += 46 + buffer.readUInt16LE(offset + 28) + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_ENTRY_SIGNATURE) return;
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const data = buffer.subarray(dataStart, Math.min(buffer.length, dataStart + compressedSize));

    if (method === 0) {
      remaining -= data.length;
    } else if (method === 8) {
      try {
        // +1 : produire un octet de plus que le reste du budget suffit à constater le dépassement.
        remaining -= inflateRawSync(data, { maxOutputLength: Math.max(1, remaining + 1) }).length;
      } catch (error) {
        if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge();
        return; // flux corrompu : la lecture normale signalera le fichier invalide
      }
    } else {
      return; // méthode inconnue : la lecture normale la refusera
    }
    if (remaining < 0) throw tooLarge();
  }
};

/** Contrôle 1 : à appeler AVANT `workbook.xlsx.load` (taille déclarée, puis taille réelle). */
export const assertWorkbookUncompressedSize = (
  buffer: Buffer,
  maxBytes = MAX_IMPORT_UNCOMPRESSED_BYTES
): void => {
  const size = declaredUncompressedSize(buffer);
  if (size !== null && size > maxBytes) throw tooLarge();
  if (size !== null) assertActualUncompressedSize(buffer, maxBytes);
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
