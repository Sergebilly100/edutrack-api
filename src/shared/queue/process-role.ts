/**
 * Audit F-T8-05 : rôle du processus, pour sortir les traitements lourds (bulletins PDF,
 * imports, cache financier, SMS) du processus qui sert l'API.
 *
 * - `all` (défaut) : API HTTP + workers BullMQ dans le même processus (comportement historique) ;
 * - `api` : API HTTP seule ; les jobs sont mis en file mais traités ailleurs ;
 * - `worker` : workers BullMQ (+ /health et /ready) ; à déployer comme service séparé, non exposé.
 *
 * Les planifications (`upsertJobScheduler`) sont idempotentes : chaque rôle peut les poser.
 */
export type ProcessRole = 'all' | 'api' | 'worker';

const parseProcessRole = (raw: string | undefined): ProcessRole => {
  const value = (raw ?? 'all').trim().toLowerCase();
  if (value === 'all' || value === 'api' || value === 'worker') return value;
  throw new Error(`[process-role] PROCESS_ROLE invalide : « ${raw} » (attendu : all, api ou worker)`);
};

export const PROCESS_ROLE: ProcessRole = parseProcessRole(process.env.PROCESS_ROLE);

/** Ce processus consomme-t-il les files BullMQ ? */
export const RUNS_WORKERS = PROCESS_ROLE !== 'api';

/** Options à passer à chaque `new Worker(...)` : un processus `api` ne démarre aucun worker. */
export const workerRunOptions = { autorun: RUNS_WORKERS } as const;
