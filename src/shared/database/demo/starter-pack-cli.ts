import { writeStarterPack } from './starter-pack.js';

writeStarterPack()
  .then((files) => {
    console.info(`Fichiers d'import du scénario « démarrage » :\n  ${files.teachers}\n  ${files.students}`);
    process.exit(0);
  })
  .catch(() => {
    console.error('DEMO_STARTER_PACK_FAILED: impossible d\'écrire les fichiers.');
    process.exit(1);
  });
