/**
 * Socle commun des documents PDF IvoirEdu (A4 portrait, noir / gris / blanc, titres à empattement).
 * Tous les documents s'appuient sur ce module : un seul jeu de composants, de formats et de politiques.
 */
export { KitDocument, type KitDocumentOptions, type TextStyle } from './document.js';
export { drawDocumentHeader, drawContinuationHeader, type DocumentHeaderProps } from './header.js';
export { drawContextBox, type ContextCell } from './context-box.js';
export { drawSummaryStrip, stripCellWidths, type SummaryCell } from './summary-strip.js';
export {
  drawDataTable,
  computeColumnWidths,
  type DataTableProps,
  type TableColumn,
  type TableItem,
  type TableCellContent,
} from './data-table.js';
export { drawAmountBlock, drawCutLine, type AmountBlockProps } from './amount-block.js';
export { drawChiefBox, CHIEF_BOX_HEIGHT, CHIEF_LABEL, type ChiefBoxProps } from './chief-box.js';
export { drawDocumentFooters, footerLeftText } from './footer.js';
export {
  documentPolicies,
  resolveChiefBox,
  resolveChiefBoxFor,
  offersChiefBoxOption,
  type ChiefBoxPolicy,
  type ChiefBoxDecision,
  type DocumentPolicy,
  type DocumentType,
} from './policies.js';
export { embedImageSafe, loadChiefSealsForDocument, withFallback, IMAGE_LOAD_TIMEOUT_MS } from './images.js';
export * from './formats.js';
export { KIT_PALETTE, PAGE, MARGIN, CONTENT_W, TYPE } from './tokens.js';
