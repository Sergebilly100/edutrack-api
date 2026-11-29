import argon2 from 'argon2';

import { PermissionsRepository } from './permissions.repository.js';
import { buildPermissionCatalogue } from './permissions.catalogue.js';
import { recordPasswordReset } from '../../shared/auth/token-version.js';

type ClaimsCoreFields = {
  sub: string;
  role: 'director' | 'super_admin' | 'staff' | 'teacher' | 'parent';
  schemaName: string;
};
import { PERMISSION_KEYS, STAFF_BASE_PERMISSIONS, TEACHER_ROLE_PERMISSIONS } from './permissions.types.js';
import type { PermissionKey } from '../../shared/types/index.js';
import { getPlanLimitsBySchemaName } from '../../shared/utils/users-limit.js';

const extractDbError = (error: unknown): { code: string; constraint: string; detail: string } => {
  if (typeof error !== 'object' || error === null) {
    return { code: '', constraint: '', detail: '' };
  }
  return {
    code: 'code' in error ? String((error as { code: unknown }).code) : '',
    constraint: 'constraint' in error ? String((error as { constraint: unknown }).constraint) : '',
    detail: 'detail' in error ? String((error as { detail: unknown }).detail) : '',
  };
};

const ALL_PERMISSIONS_SET = new Set<PermissionKey>(PERMISSION_KEYS);
const STAFF_BASE_PERMISSIONS_SET = new Set<PermissionKey>(STAFF_BASE_PERMISSIONS);
const SMS_TEMPLATE_PERMISSION: PermissionKey = 'settings.sms_templates';
const SUBSCRIPTION_PERMISSIONS = new Set<PermissionKey>([
  'subscriptions.view',
  'subscriptions.create',
  'subscriptions.edit',
  'subscriptions.renew',
  'subscriptions.cancel',
  'subscriptions.password.reset',
  'subscriptions.revenue',
]);

const ORDERED_PERMISSION_KEYS: readonly PermissionKey[] = [...PERMISSION_KEYS, ...TEACHER_ROLE_PERMISSIONS];

const dedupePermissions = (permissions: readonly PermissionKey[]): PermissionKey[] => {
  const uniq = new Set<PermissionKey>(permissions);
  return ORDERED_PERMISSION_KEYS.filter((key) => uniq.has(key));
};

const baseRolePermissions = (role: ClaimsCoreFields['role']): Set<PermissionKey> => {
  if (role === 'director' || role === 'super_admin') {
    return new Set(ALL_PERMISSIONS_SET);
  }

  if (role === 'staff') {
    return new Set(STAFF_BASE_PERMISSIONS_SET);
  }

  if (role === 'teacher') {
    return new Set<PermissionKey>(TEACHER_ROLE_PERMISSIONS);
  }

  return new Set();
};

const withFeaturePermissionGuards = (
  permissions: readonly PermissionKey[],
  options: { canEditSmsTemplate: boolean; monetizeParentAlerts: boolean }
): PermissionKey[] => {
  const smsGuarded = options.canEditSmsTemplate
    ? permissions
    : permissions.filter((permission) => permission !== SMS_TEMPLATE_PERMISSION);

  if (options.monetizeParentAlerts) {
    return dedupePermissions(smsGuarded);
  }

  return dedupePermissions(
    smsGuarded.filter((permission) => !SUBSCRIPTION_PERMISSIONS.has(permission))
  );
};

export class PermissionsModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'PermissionsModuleError';
  }
}

export class PermissionsService {
  constructor(private readonly repository: PermissionsRepository) {}

  private async requireSchoolConfig(schemaName: string) {
    const config = await this.repository.getSchoolConfigBySchemaName(schemaName);
    if (!config) {
      throw new PermissionsModuleError('École introuvable.', 404, 'TENANT_NOT_FOUND');
    }
    return config;
  }

  async getCatalogue(schemaName: string) {
    const config = await this.requireSchoolConfig(schemaName);
    return buildPermissionCatalogue({
      canEditSmsTemplate: config.can_edit_sms_template && config.sms_mode !== 'disabled',
      smsEnabled: config.sms_enabled,
      monetizeParentAlerts: config.monetize_parent_alerts,
    });
  }

  private async validateSavablePermissions(schemaName: string, permissions: readonly PermissionKey[]) {
    const catalogue = await this.getCatalogue(schemaName);
    for (const key of new Set(permissions)) {
      const entry = catalogue.permissions.find((permission) => permission.key === key);
      if (!entry) {
        throw new PermissionsModuleError('Permission inconnue', 400, 'INVALID_PERMISSION');
      }
      if (!entry.available) {
        throw new PermissionsModuleError(
          `${entry.label} : ${entry.unavailableReason}`, 403, 'PERMISSION_FEATURE_UNAVAILABLE'
        );
      }
    }
    return dedupePermissions(permissions);
  }

  async getSchoolConfig(schemaName: string) {
    const { school } = await this.getConfig(schemaName, false);
    return { school };
  }

  // Règle d'exclusivité : la permission de finalisation de la conduite ne peut
  // être détenue que par un seul poste actif à la fois dans l'école.
  /**
   * Permission à EXCLUSIVITÉ UNIQUE dans l'école : un seul poste actif peut
   * détenir conduct.finalize (l'éducateur qui arrête la note définitive de
   * conduite). Toutes les autres permissions restent partageables librement.
   * La règle s'applique à createPosition ET updatePosition ; le poste en cours
   * d'édition est exclu du conflit pour pouvoir conserver sa permission.
   */
  private static readonly EXCLUSIVE_PERMISSION: PermissionKey = 'conduct.finalize';

  private async assertExclusivePermissionAvailable(
    permissions: readonly PermissionKey[],
    excludePositionId?: string
  ): Promise<void> {
    if (!permissions.includes(PermissionsService.EXCLUSIVE_PERMISSION)) {
      return;
    }

    const holder = await this.repository.findPositionHoldingExclusivePermission(
      PermissionsService.EXCLUSIVE_PERMISSION,
      excludePositionId
    );

    if (holder) {
      throw new PermissionsModuleError(
        `Cette permission est déjà attribuée au poste ${holder.name}, retirez-la d'abord avant de l'attribuer à un autre poste`,
        409,
        'CONDUCT_FINALIZE_ALREADY_HELD'
      );
    }
  }

  async getConfig(schemaName: string, includeAdministration = true) {
    const [schoolConfig, positions, users, currentUsers, adminUsersCount] = await Promise.all([
      this.repository.getSchoolConfigBySchemaName(schemaName),
      includeAdministration ? this.repository.listPositions() : Promise.resolve([]),
      includeAdministration ? this.repository.listAdministrativeUsers() : Promise.resolve([]),
      includeAdministration ? this.repository.countActiveUsers() : Promise.resolve(0),
      includeAdministration ? this.repository.countActiveAdministrativeUsers() : Promise.resolve(0),
    ]);

    if (!schoolConfig) {
      throw new PermissionsModuleError('École introuvable.', 404, 'TENANT_NOT_FOUND');
    }

    return {
      school: {
        name: schoolConfig.name,
        subdomain: schoolConfig.subdomain,
        smsMode: schoolConfig.sms_mode,
        city: schoolConfig.city ?? '',
        address: schoolConfig.address ?? '',
        teachingType: schoolConfig.teaching_type ?? 'general',
        maxUsers: schoolConfig.max_users,
        ...(includeAdministration ? { currentUsers: adminUsersCount, totalUsers: currentUsers, adminUsersCount } : {}),
        canEditSmsTemplate: schoolConfig.can_edit_sms_template,
        allowTeacherQrSkip: schoolConfig.allow_teacher_qr_skip,
        teacherLateToleranceMinutes: schoolConfig.teacher_late_tolerance_minutes,
        evaluationGraceDays: schoolConfig.evaluation_grace_days,
        evaluationLateDays: schoolConfig.evaluation_late_days,
        logoUrl: schoolConfig.logo_url?.startsWith('r2://') ? null : schoolConfig.logo_url,
        activeSchoolYear: schoolConfig.active_school_year,
        studentAssignmentEnabled: schoolConfig.student_assignment_enabled,
      },
      limits: {
        maxAdminPositions: schoolConfig.max_admin_positions,
      },
      // Retourner les attributions enregistrées sans les filtrer : les droits
      // inactifs sont expliqués par le catalogue, jamais retirés à la lecture.
      positions,
      users,
    };
  }

  async updateSchoolConfig(
    schemaName: string,
    input: {
      name?: string;
      city?: string;
      address?: string;
      teachingType?: string;
      logoUrl?: string | null;
      stampImageUrl?: string | null;
      signatureImageUrl?: string | null;
      activeSchoolYear?: string | null;
      allowTeacherQrSkip?: boolean;
      teacherLateToleranceMinutes?: number;
      evaluationGraceDays?: number;
      evaluationLateDays?: number;
      studentAssignmentEnabled?: boolean;
    }
  ) {
    if (input.evaluationGraceDays !== undefined || input.evaluationLateDays !== undefined) {
      const current = await this.repository.getSchoolConfigBySchemaName(schemaName);
      if (!current) throw new PermissionsModuleError('École introuvable.', 404, 'TENANT_NOT_FOUND');
      const grace = input.evaluationGraceDays ?? current.evaluation_grace_days;
      const late = input.evaluationLateDays ?? current.evaluation_late_days;
      if (grace >= late) {
        throw new PermissionsModuleError('Le seuil de retard doit dépasser le délai de grâce', 400, 'INVALID_EVALUATION_DELAYS');
      }
    }
    await this.repository.updateSchoolConfig(schemaName, input);
    return this.getSchoolConfig(schemaName);
  }

  async listPositions(schemaName: string) {
    const schoolConfig = await this.repository.getSchoolConfigBySchemaName(schemaName);
    if (!schoolConfig) {
      throw new PermissionsModuleError('École introuvable.', 404, 'TENANT_NOT_FOUND');
    }

    const positions = await this.repository.listPositions();
    return { positions };
  }

  async createPosition(input: {
    name: string;
    permissions: PermissionKey[];
    createdBy: string;
    schemaName: string;
  }) {
    if (input.permissions.includes(PermissionsService.EXCLUSIVE_PERMISSION)) {
      return this.repository.withExclusivePermissionLock((repository) =>
        new PermissionsService(repository).saveNewPosition(input)
      );
    }
    return this.saveNewPosition(input);
  }

  private async saveNewPosition(input: {
    name: string; permissions: PermissionKey[]; createdBy: string; schemaName: string;
  }) {
    const guardedPermissions = await this.validateSavablePermissions(input.schemaName, input.permissions);
    await this.assertExclusivePermissionAvailable(guardedPermissions);

    const position = await this.repository.createPosition({
      name: input.name,
      permissions: guardedPermissions,
      createdBy: input.createdBy,
    });

    return { position };
  }

  async updatePosition(
    positionId: string,
    input: { name?: string; permissions?: PermissionKey[]; schemaName: string }
  ) {
    if (input.permissions?.includes(PermissionsService.EXCLUSIVE_PERMISSION)) {
      return this.repository.withExclusivePermissionLock((repository) =>
        new PermissionsService(repository).savePositionChanges(positionId, input)
      );
    }
    return this.savePositionChanges(positionId, input);
  }

  private async savePositionChanges(
    positionId: string,
    input: { name?: string; permissions?: PermissionKey[]; schemaName: string }
  ) {
    // Un changement de nom conserve les droits existants, même si un service
    // a été désactivé depuis leur attribution.
    if (input.permissions === undefined) await this.requireSchoolConfig(input.schemaName);
    const nextPermissions =
      input.permissions !== undefined
        ? await this.validateSavablePermissions(input.schemaName, input.permissions)
        : undefined;

    if (nextPermissions) {
      await this.assertExclusivePermissionAvailable(nextPermissions, positionId);
    }

    const position = await this.repository.updatePosition(positionId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(nextPermissions ? { permissions: nextPermissions } : {}),
    });

    if (!position) {
      throw new PermissionsModuleError('Poste introuvable.', 404, 'POSITION_NOT_FOUND');
    }

    return { position };
  }

  async deletePosition(positionId: string) {
    const existingPosition = await this.repository.findPositionById(positionId);
    if (!existingPosition) {
      throw new PermissionsModuleError('Poste introuvable.', 404, 'POSITION_NOT_FOUND');
    }

    if (existingPosition.assignmentsCount > 0) {
      throw new PermissionsModuleError(
        'Ce poste a encore des personnes affectées.',
        409,
        'POSITION_HAS_ASSIGNMENTS'
      );
    }

    await this.repository.deletePosition(positionId);
    return { deleted: true };
  }

  async assignPosition(input: {
    positionId: string;
    userId: string;
    assignedBy: string;
  }) {
    const [position, userAssignable] = await Promise.all([
      this.repository.findPositionById(input.positionId),
      this.repository.canReceivePositionAssignment(input.userId),
    ]);

    if (!position) {
      throw new PermissionsModuleError('Poste introuvable.', 404, 'POSITION_NOT_FOUND');
    }

    if (!userAssignable) {
      throw new PermissionsModuleError(
        'Seuls les utilisateurs administratifs actifs peuvent être affectés à un poste.',
        400,
        'INVALID_ASSIGNMENT_TARGET'
      );
    }

    await this.repository.assignPosition({
      positionId: input.positionId,
      userId: input.userId,
      assignedBy: input.assignedBy,
    });

    const assignmentsCount = await this.repository.countAssignments(input.positionId);
    return { assigned: true, assignmentsCount };
  }

  async unassignPosition(positionId: string, userId: string) {
    const position = await this.repository.findPositionById(positionId);
    if (!position) {
      throw new PermissionsModuleError('Poste introuvable.', 404, 'POSITION_NOT_FOUND');
    }

    await this.repository.unassignPosition(positionId, userId);
    const assignmentsCount = await this.repository.countAssignments(positionId);
    return { removed: true, assignmentsCount };
  }

  async createAdministrativeUser(
    input: {
      name: string;
      email?: string;
      phone?: string;
      password: string;
    },
    context: { schemaName: string }
  ) {
    // Audit F-T7-37 (Q-T7h-2) : `max_users` est le quota de professeurs ; les
    // comptes administratifs sont bornés par `max_admin_positions` seulement.
    const [schoolConfig, planLimits, currentAdminCount] = await Promise.all([
      this.repository.getSchoolConfigBySchemaName(context.schemaName),
      getPlanLimitsBySchemaName(context.schemaName),
      this.repository.countActiveAdministrativeUsers(),
    ]);

    if (!schoolConfig) {
      throw new PermissionsModuleError('École introuvable.', 404, 'TENANT_NOT_FOUND');
    }

    if (currentAdminCount >= planLimits.max_admin_positions) {
      throw new PermissionsModuleError(
        'Limite du plan atteinte',
        403,
        'ADMIN_USERS_LIMIT_REACHED'
      );
    }

    const passwordHash = await argon2.hash(input.password);

    // Contrôle définitif sous verrou, dans la transaction de création (même règle que les professeurs).
    return this.repository.withStaffQuotaLock(async (repository, quota) => {
      if (quota.activeStaff >= quota.maxStaff) {
        throw new PermissionsModuleError('Limite du plan atteinte', 403, 'ADMIN_USERS_LIMIT_REACHED');
      }

      try {
        const user = await repository.createAdministrativeUser({
          name: input.name,
          email: input.email ?? null,
          phone: input.phone ?? null,
          passwordHash,
        });

        return { user };
      } catch (error) {
        const dbErr = extractDbError(error);

        if (dbErr.code === '23505') {
          // tenter la réactivation d'abord
          const reactivatedUser = await repository.reactivateInactiveAdministrativeUserByContact({
            name: input.name,
            email: input.email ?? null,
            phone: input.phone ?? null,
            passwordHash,
          });

          if (reactivatedUser) {
            return { user: reactivatedUser };
          }

          // l'inactif n'existait pas → conflit sur un user actif
          if (dbErr.constraint.includes('users_email_unique') || dbErr.detail.includes('(email)')) {
            throw new PermissionsModuleError('Cet email est déjà utilisé', 409, 'EMAIL_ALREADY_USED');
          }

          if (dbErr.constraint.includes('users_phone_unique') || dbErr.detail.includes('(phone)')) {
            throw new PermissionsModuleError('Ce numéro est déjà utilisé', 409, 'PHONE_ALREADY_USED');
          }

          // autre contrainte unique non identifiée
          throw new PermissionsModuleError('Un utilisateur avec ces informations existe déjà', 409, 'DUPLICATE_USER');
        }

        throw error;
      }
    });
  }

  async updateAdministrativeUser(
    userId: string,
    input: { name?: string; email?: string | null; phone?: string | null }
  ) {
    const existingUser = await this.repository.findAdministrativeUserById(userId);
    if (!existingUser) {
      throw new PermissionsModuleError(
        'Utilisateur administratif introuvable',
        404,
        'ADMIN_USER_NOT_FOUND'
      );
    }

    try {
      const user = await this.repository.updateAdministrativeUser(userId, input);
      if (!user) {
        throw new PermissionsModuleError(
          'Utilisateur administratif introuvable',
          404,
          'ADMIN_USER_NOT_FOUND'
        );
      }

      return { user };
    } catch (error) {
      const dbErr = extractDbError(error);

      if (
        dbErr.code === '23505' &&
        (dbErr.constraint.includes('users_email_unique') || dbErr.detail.includes('(email)'))
      ) {
        throw new PermissionsModuleError('Cet email est déjà utilisé', 409, 'EMAIL_ALREADY_USED');
      }

      if (
        dbErr.code === '23505' &&
        (dbErr.constraint.includes('users_phone_unique') || dbErr.detail.includes('(phone)'))
      ) {
        throw new PermissionsModuleError('Ce numéro est déjà utilisé', 409, 'PHONE_ALREADY_USED');
      }

      throw error;
    }
  }

  async deleteAdministrativeUser(userId: string) {
    const existingUser = await this.repository.findAdministrativeUserById(userId);
    if (!existingUser) {
      throw new PermissionsModuleError(
        'Utilisateur administratif introuvable',
        404,
        'ADMIN_USER_NOT_FOUND'
      );
    }

    await this.repository.deactivateAdministrativeUser(userId);
    return { deleted: true };
  }

  async resetAdministrativeUserPassword(
    userId: string,
    input: { newPassword: string; schemaName: string }
  ) {
    const existingUser = await this.repository.findAdministrativeUserById(userId);
    if (!existingUser) {
      throw new PermissionsModuleError(
        'Utilisateur administratif introuvable',
        404,
        'ADMIN_USER_NOT_FOUND'
      );
    }

    const passwordHash = await argon2.hash(input.newPassword);
    await this.repository.updateAdministrativeUserPasswordHash(userId, passwordHash);
    await this.repository.revokeAllUserRefreshTokens(userId);
    await recordPasswordReset(input.schemaName, userId);
    return { updated: true };
  }

  /**
   * Audit F-T7-25 / Q-T7a-1 : la gestion des postes peut être déléguée, mais un
   * délégué ne crée jamais plus puissant que lui. Pour tout acteur autre que le
   * directeur (ou le super-administrateur) :
   * - il n'accorde que des permissions qu'il détient lui-même ;
   * - il ne modifie, ne supprime ni ne s'attribue son propre poste ;
   * - il n'agit pas sur un poste ou un compte qui détient un droit qu'il n'a pas,
   *   ni sur son propre compte (il change son mot de passe par son profil).
   */
  async assertDelegationAllowed(
    actor: Pick<ClaimsCoreFields, 'sub' | 'role' | 'schemaName'>,
    target: {
      permissions?: readonly PermissionKey[];
      positionId?: string;
      /** Modification ou suppression du poste (interdites sur son propre poste). */
      editsPosition?: boolean;
      userId?: string;
      assigneeUserId?: string;
    }
  ): Promise<void> {
    if (actor.role === 'director' || actor.role === 'super_admin') return;
    const owned = new Set(await resolveEffectivePermissions(this.repository, actor));
    const assertOwned = (permissions: readonly PermissionKey[]) => {
      const missing = permissions.filter((permission) => !owned.has(permission));
      if (missing.length > 0) {
        throw new PermissionsModuleError(
          'Vous ne pouvez pas accorder ou gérer des droits que vous ne détenez pas vous-même.',
          403,
          'DELEGATION_EXCEEDS_OWN_PERMISSIONS'
        );
      }
    };
    const forbidSelf = () => {
      throw new PermissionsModuleError(
        'Seul le directeur peut modifier vos propres droits ou votre compte par cette action.',
        403,
        'DELEGATION_SELF_FORBIDDEN'
      );
    };

    if (target.permissions) assertOwned(target.permissions);
    if (target.assigneeUserId === actor.sub) forbidSelf();
    if (target.positionId) {
      const position = await this.repository.findPositionById(target.positionId);
      if (position) {
        if (target.editsPosition && await this.repository.isUserAssignedToPosition(actor.sub, target.positionId)) forbidSelf();
        assertOwned(position.permissions as PermissionKey[]);
      }
    }
    if (target.userId) {
      if (target.userId === actor.sub) forbidSelf();
      const user = await this.repository.findAdministrativeUserById(target.userId);
      if (user) {
        assertOwned(await resolveEffectivePermissions(this.repository, {
          sub: target.userId,
          role: user.role === 'secretary' ? 'staff' : user.role as ClaimsCoreFields['role'],
          schemaName: actor.schemaName,
        }));
      }
    }
  }

  async getEffectivePermissions(
    claims: Pick<ClaimsCoreFields, 'sub' | 'role' | 'schemaName'>
  ) {
    const permissions = await resolveEffectivePermissions(this.repository, claims);

    return {
      userId: claims.sub,
      role: claims.role,
      permissions,
    };
  }
}

export const resolveEffectivePermissions = async (
  repository: PermissionsRepository,
  claims: Pick<ClaimsCoreFields, 'sub' | 'role' | 'schemaName'>
): Promise<PermissionKey[]> => {
  const rolePermissions = baseRolePermissions(claims.role);
  if (claims.role === 'super_admin') {
    return dedupePermissions([...rolePermissions]);
  }

  const schoolConfig = await repository.getSchoolConfigBySchemaName(claims.schemaName);
  // Plan 1 (aucun SMS) : les modèles SMS n'ont plus d'objet, le droit n'est pas accordé.
  const canEditSmsTemplate = (schoolConfig?.can_edit_sms_template ?? false) && schoolConfig?.sms_mode !== 'disabled';
  const monetizeParentAlerts = schoolConfig?.monetize_parent_alerts ?? false;

  if (claims.role === 'director') {
    return withFeaturePermissionGuards([...rolePermissions], {
      canEditSmsTemplate,
      monetizeParentAlerts,
    });
  }

  const assignedPermissions = await repository.listAssignedPermissions(claims.sub);
  const effective = new Set<PermissionKey>([...rolePermissions, ...assignedPermissions]);
  return withFeaturePermissionGuards([...effective], {
    canEditSmsTemplate,
    monetizeParentAlerts,
  });
};

export const buildPermissionsService = (db: ConstructorParameters<typeof PermissionsRepository>[0]) =>
  new PermissionsService(new PermissionsRepository(db));
