import { logSwallowed } from '../../observability/logger.js';

/**
 * Résout avec `fallback` si `task` dépasse `timeoutMs` ou échoue ; ne lève jamais.
 * `onIncident` reçoit la raison (jamais de donnée personnelle).
 */
export const withFallback = async <T>(
  task: Promise<T>,
  fallback: T,
  timeoutMs: number,
  onIncident?: (reason: 'timeout' | 'error') => void
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      onIncident?.('timeout');
      resolve(fallback);
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      task.catch((error: unknown) => {
        logSwallowed('pdf.kit-image', error);
        onIncident?.('error');
        return fallback;
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** Délai court : au-delà, le document est généré sans l'image. */
export const IMAGE_LOAD_TIMEOUT_MS = 8_000;
