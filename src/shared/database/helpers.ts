import type { QueryResult, QueryResultRow } from 'pg';

/**
 * Generic database helpers pour éliminer duplication
 */

export const getRows = <TRow extends QueryResultRow>(result: QueryResult<TRow>): TRow[] =>
  result.rows;
