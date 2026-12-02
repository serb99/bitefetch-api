import type { PoolClient } from 'pg';
import { AppError } from '../errors/AppError';

// Every admin tooling action writes one row to admin_audit_log, in the same transaction as the change
// (so a rolled-back action leaves no audit row, and a committed one always has one). Kept 24 months (retention).
type AuditTarget = 'application' | 'user' | 'incident' | 'setting' | 'order';

async function writeAudit(
    client: PoolClient,
    adminId: string,
    action: string,
    targetType: AuditTarget,
    targetId: string,
    details: Record<string, unknown> = {},
): Promise<void> {
    await client.query(
        `INSERT INTO admin_audit_log (admin_id, action, target_type, target_id, details)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [adminId, action, targetType, targetId, JSON.stringify(details)],
    );
}

function adminActor(adminId: string): string {
    return `admin:${adminId}`;
}

// The admin saw an older version: someone changed the row in between
function versionConflict(current: { status: string; version: number }): AppError {
    return new AppError(409, 'VERSION_CONFLICT', 'This changed since you loaded it; reload and try again', current);
}

export { writeAudit, adminActor, versionConflict };
export type { AuditTarget };
