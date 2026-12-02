import 'dotenv/config';
import { Client } from 'pg';
import { runner } from 'node-pg-migrate';

// "verify migrate:down / migrate:up round trip on an empty DB": `npm run migrate:roundtrip`.
// Creates a throwaway database <DB_NAME>_roundtrip, runs every migration up, takes a fingerprint of the schema
// (tables, columns, constraints, indexes, triggers, functions, enum values, settings), runs every migration DOWN to
// an empty schema, up again, and compares the second fingerprint with the first. Then drops the database.
// It never touches DB_NAME or DB_NAME_TEST themselves.

const base = {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
};
const dbName = `${process.env.DB_NAME}_roundtrip`;

async function admin<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ ...base, database: 'postgres' });
    await client.connect();
    try {
        return await fn(client);
    } finally {
        await client.end();
    }
}

async function migrate(direction: 'up' | 'down'): Promise<number> {
    const done = await runner({
        databaseUrl: { ...base, database: dbName },
        dir: 'migrations',
        migrationsTable: 'pgmigrations',
        direction,
        count: Infinity,
        log: () => {},                 // quiet: the summary below is enough
        verbose: false,
    });
    return done.length;
}

// Everything a migration creates, as sorted text lines
async function fingerprint(): Promise<string[]> {
    const client = new Client({ ...base, database: dbName });
    await client.connect();
    try {
        const queries = [
            `SELECT 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '')
               FROM information_schema.columns WHERE table_schema = 'public'`,
            `SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
               FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
            `SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'public'`,
            `SELECT 'trigger ' || tgrelid::regclass || ' ' || tgname FROM pg_trigger WHERE NOT tgisinternal`,
            `SELECT 'function ' || p.proname || ' ' || md5(p.prosrc)
               FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace`,
            `SELECT 'enum ' || t.typname || ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
               FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid GROUP BY t.typname`,
            `SELECT 'setting ' || key || ' = ' || value::text FROM platform_settings`,
        ];
        const lines: string[] = [];
        for (const sql of queries) {
            const { rows } = await client.query<{ '?column?': string }>(sql);
            lines.push(...rows.map((r) => Object.values(r)[0] as string));
        }
        return lines.sort();
    } finally {
        await client.end();
    }
}

async function tableCount(): Promise<number> {
    const client = new Client({ ...base, database: dbName });
    await client.connect();
    try {
        const { rows } = await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'pgmigrations'`,
        );
        return rows[0].n;
    } finally {
        await client.end();
    }
}

async function main(): Promise<void> {
    if (!process.env.DB_NAME) throw new Error('DB_NAME is not set');
    await admin((c) => c.query(`DROP DATABASE IF EXISTS "${dbName}"`));
    await admin((c) => c.query(`CREATE DATABASE "${dbName}"`));
    try {
        const up1 = await migrate('up');
        const first = await fingerprint();
        console.log(`up:   ${up1} migrations, ${first.length} schema items`);

        const down = await migrate('down');
        const left = await tableCount();
        console.log(`down: ${down} migrations, ${left} tables left`);
        if (left !== 0) throw new Error(`down left ${left} tables behind`);

        const up2 = await migrate('up');
        const second = await fingerprint();
        console.log(`up:   ${up2} migrations, ${second.length} schema items`);

        const onlyFirst = first.filter((l) => !second.includes(l));
        const onlySecond = second.filter((l) => !first.includes(l));
        if (onlyFirst.length || onlySecond.length) {
            console.error('Schema differs after the round trip:');
            onlyFirst.forEach((l) => console.error(`  - ${l}`));
            onlySecond.forEach((l) => console.error(`  + ${l}`));
            process.exitCode = 1;
        } else {
            console.log('Round trip OK: the schema after down + up is identical to the first up.');
        }
    } finally {
        await admin((c) => c.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`));
    }
}

main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
});
