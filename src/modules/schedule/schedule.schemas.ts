import { civilDateSchema } from '../../shared/utils/date-validation.js';
import { z } from 'zod';
import { mondayDateSchema, sundayDateSchema } from '../../shared/utils/schedule-period.js';
import { isValidScheduleInterval, scheduleTimeSchema } from '../../shared/utils/schedule-time.js';

const dateStringSchema = civilDateSchema;

export const periodPayloadSchema = z
  .object({
    name: z.string().trim().min(1).max(150),
    valid_from: mondayDateSchema,
    valid_to: sundayDateSchema,
  })
  .refine((value) => value.valid_from <= value.valid_to, {
    message: 'La date de fin doit être postérieure ou égale à la date de début.',
    path: ['valid_to'],
  });

export const periodUpdatePayloadSchema = z
  .object({
    name: z.string().trim().min(1).max(150).optional(),
    valid_from: mondayDateSchema.optional(),
    valid_to: sundayDateSchema.optional(),
    is_active: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((v) => v !== undefined), {
    message: 'Modifiez au moins un champ.',
  })
  .refine(
    (value) => {
      if (!value.valid_from || !value.valid_to) {
        return true;
      }
      return value.valid_from <= value.valid_to;
    },
    {
      message: 'La date de fin doit être postérieure ou égale à la date de début.',
      path: ['valid_to'],
    }
  );

export const periodDuplicatePayloadSchema = z
  .object({
    new_name: z.string().trim().min(1).max(150),
    new_valid_from: mondayDateSchema,
    new_valid_to: sundayDateSchema,
  })
  .refine((value) => value.new_valid_from <= value.new_valid_to, {
    message: 'La date de fin doit être postérieure ou égale à la date de début.',
    path: ['new_valid_to'],
  });

/**
 * schedulePayloadSchema accepte deux formes :
 *
 * Forme A (backward compat) : time_slot_id fourni → on l'utilise directement.
 * Forme B (nouveau)          : start_time + end_time fournis → résolution côté service.
 *
 * La validation Zod discrimine via `.refine` pour s'assurer qu'on a l'un ou l'autre.
 */
export const schedulePayloadSchema = z
  .object({
    schedule_period_id: z.string().uuid(),
    teacher_id: z.string().uuid(),
    class_id: z.string().uuid(),
    room_id: z.string().uuid(),
    // Optionnel - si absent, start_time + end_time sont requis
    time_slot_id: z.string().uuid().optional(),
    // Horaires libres (alternative à time_slot_id)
    start_time: scheduleTimeSchema.optional(),
    end_time: scheduleTimeSchema.optional(),
    day_of_week: z.number().int().min(1).max(6),
    subject_id: z.string().uuid(),
    subject: z.string().trim().min(1).max(100).optional(),
    effective_from: dateStringSchema.optional(),
    // Type de récurrence : 'recurring' (toutes les semaines de la période)
    // ou 'one_shot' (uniquement la date effective_from, ex: rattrapage)
    recurrence: z.enum(['recurring', 'one_shot']).optional(),
    // Portée de la modification (PUT uniquement) :
    // - 'this' : uniquement cette occurrence (exception + one-shot)
    // - 'this_and_following' : à partir de cette date (clôture + nouvelle version)
    // - 'all' : toutes les occurrences (UPDATE direct)
    update_scope: z.enum(['this', 'this_and_following', 'all']).optional(),
    is_active: z.boolean().optional(),
  })
  .refine(
    (value) => {
      // Exactement l'un des deux modes doit être fourni
      const hasSlotId = !!value.time_slot_id;
      const hasTimes = !!value.start_time && !!value.end_time;
      return hasSlotId || hasTimes;
    },
    {
      message: 'Choisissez un créneau, ou indiquez une heure de début et une heure de fin.',
      path: ['time_slot_id'],
    }
  )
  .refine(
    (value) => {
      // Si les deux heures sont fournies, vérifier start < end
      if (!value.start_time || !value.end_time) return true;
      return isValidScheduleInterval(value.start_time, value.end_time);
    },
    {
      message: 'L’heure de début doit précéder l’heure de fin.',
      path: ['end_time'],
    }
  )
  .refine(
    (value) => {
      // Un créneau one-shot doit avoir une date d'occurrence
      if (value.recurrence !== 'one_shot') return true;
      return !!value.effective_from;
    },
    {
      message: 'La date du cours unique est obligatoire.',
      path: ['effective_from'],
    }
  );

