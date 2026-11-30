import { HISTORICAL_YEAR_LABEL, STARTER_CLASSES, writeStarterPack } from './starter-pack.js';

writeStarterPack()
  .then((files) => {
    console.info(`Fichiers d'import (démarrage, recette, démonstration) :\n  ${Object.values(files).join('\n  ')}`);
    console.info(`Import des élèves : saisir l'année ${HISTORICAL_YEAR_LABEL} ; anciennes classes → nouvelles : `
      + STARTER_CLASSES.map((entry) => `${entry.previous} → ${entry.next}`).join(', '));
    process.exit(0);
  })
  .catch(() => {
    console.error('DEMO_STARTER_PACK_FAILED: impossible d\'écrire les fichiers.');
    process.exit(1);
  });
