import { pool } from '../database/pool';
import { withTransaction } from '../database/transaction';
import { AppError } from '../errors/AppError';
import { adminActor, writeAudit } from './adminAudit';
import { clearSettingsCache } from './settingsService';

// Platform settings: the admin reads and changes them, within a range per key (a typo like 0 for the
// payment window or 9999999 for the delivery fee would break the platform). Every change is audited.
// The API process drops its 10 s settings cache at once; the worker picks the new value up within 10 s.

type Rule = { min: number; max: number; integer?: boolean };

const S = 1;
const MIN = 60;
const H = 3600;
const D = 86400;

// Keys missing here cannot be changed from the admin screen (they show as read-only)
const RULES: Record<string, Rule> = {
    accept_window_s: { min: 30 * S, max: 30 * MIN },
    capture_auto_retries: { min: 1, max: 10 },
    chat_order_window_s: { min: H, max: 7 * D },
    chat_reply_email_after_s: { min: MIN, max: D },
    chat_reply_email_every_s: { min: 10 * MIN, max: 7 * D },
    chat_support_close_after_s: { min: H, max: 90 * D },
    checkout_courier_check: { min: 0, max: 1 },
    courier_fresh_position_s: { min: 5, max: 10 * MIN },
    courier_no_position_offline_s: { min: 30, max: H },
    customer_unreachable_wait_s: { min: MIN, max: H },
    delivery_fee_base_km: { min: 0, max: 50 },
    delivery_fee_base_minor: { min: 0, max: 10_000 },
    delivery_fee_per_extra_km_minor: { min: 0, max: 5_000 },
    delivery_overdue_after_s: { min: MIN, max: 6 * H },
    dispatch_deadline_s: { min: MIN, max: 2 * H },
    dispatch_lead_s: { min: 0, max: H },
    kitchen_late_after_s: { min: MIN, max: 2 * H },
    location_check_radius_m: { min: 20, max: 2_000 },
    max_delivery_distance_m: { min: 500, max: 50_000 },
    max_payment_attempts: { min: 1, max: 20 },
    min_order_minor: { min: 0, max: 100_000 },
    offer_timeout_s: { min: 5, max: 5 * MIN },
    payment_window_s: { min: MIN, max: H },
    prep_minutes_default: { min: 5, max: 120 },
    reconcile_after_s: { min: 10, max: H },
    robot_car_fee_discount_pct: { min: 0, max: 100 },
    robot_fee_discount_pct: { min: 0, max: 100 },
    robot_idle_offline_s: { min: MIN, max: D },
    robot_max_distance_m: { min: 100, max: 20_000 },
    second_round_after_s: { min: 10, max: H },
};

type SettingView = {
    key: string;
    value: unknown;
    description: string | null;
    updatedAt: Date;
    updatedBy: { id: string; fullName: string } | null;
    editable: boolean;
    min: number | null;
    max: number | null;
};

const VIEW_SQL = `
    SELECT s.key, s.value, s.description, s.updated_at AS "updatedAt",
           CASE WHEN u.id IS NULL THEN NULL ELSE json_build_object('id', u.id::text, 'fullName', u.full_name) END AS "updatedBy"
      FROM platform_settings s
      LEFT JOIN users u ON u.id = s.updated_by`;

function withRule(row: Omit<SettingView, 'editable' | 'min' | 'max'>): SettingView {
    const rule = RULES[row.key];
    return { ...row, editable: Boolean(rule), min: rule?.min ?? null, max: rule?.max ?? null };
}

async function listSettings(): Promise<SettingView[]> {
    const { rows } = await pool.query(`${VIEW_SQL} ORDER BY s.key`);
    return rows.map(withRule);
}

async function updateSetting(adminId: string, key: string, value: number): Promise<SettingView> {
    const rule = RULES[key];
    if (!rule) {
        const exists = await pool.query('SELECT 1 FROM platform_settings WHERE key = $1', [key]);
        if (!exists.rowCount) throw new AppError(404, 'SETTING_NOT_FOUND', 'No such setting');
        throw new AppError(403, 'FORBIDDEN', 'This setting cannot be changed from the admin screen');
    }
    if (!Number.isInteger(value) || value < rule.min || value > rule.max) {
        throw new AppError(400, 'VALIDATION_ERROR', `The value must be a whole number from ${rule.min} to ${rule.max}`, {
            min: rule.min, max: rule.max,
        });
    }
    await withTransaction(async (client) => {
        const { rows } = await client.query<{ value: unknown }>(
            `SELECT value FROM platform_settings WHERE key = $1 FOR UPDATE`,
            [key],
        );
        await client.query(
            `UPDATE platform_settings SET value = $2::jsonb, updated_by = $3 WHERE key = $1`,
            [key, JSON.stringify(value), adminId],
        );
        await writeAudit(client, adminId, 'setting.update', 'setting', '0', { key, from: rows[0]?.value ?? null, to: value });
    }, adminActor(adminId), `setting ${key} = ${value}`);
    clearSettingsCache();
    const { rows } = await pool.query(`${VIEW_SQL} WHERE s.key = $1`, [key]);
    return withRule(rows[0]);
}

export { listSettings, updateSetting, RULES as SETTING_RULES };
export type { SettingView };
