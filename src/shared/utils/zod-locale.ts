import { z } from 'zod';

/**
 * Messages de validation Zod en français (« UUID invalide », « Trop petit… ») pour toute l'API.
 * Certains contrôleurs renvoient le premier message de validation tel quel à l'écran : sans cette
 * configuration, ce message était en anglais (« Invalid input: expected string… »).
 * Les messages explicites des schémas (`message: '…'`) restent prioritaires.
 */
z.config(z.locales.fr());
