import { building } from '$app/environment';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';
import * as lmsSchema from './lms-schema';
import * as lmsRelations from './lms-relations';
import { env } from '$env/dynamic/private';

const DEFAULT_POOL_MAX = 10;
const MIN_POOL_MAX = 2;
const MAX_POOL_MAX = 30;

export function parseDatabasePoolMax(raw: string | undefined): number {
	if (!raw || !raw.trim()) return DEFAULT_POOL_MAX;
	const parsed = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return DEFAULT_POOL_MAX;
	return Math.min(MAX_POOL_MAX, Math.max(MIN_POOL_MAX, parsed));
}

export function buildPostgresPoolOptions(rawPoolMax: string | undefined): {
	max: number;
	idle_timeout: number;
	connect_timeout: number;
	max_lifetime: number;
} {
	return {
		max: parseDatabasePoolMax(rawPoolMax),
		idle_timeout: 30,
		connect_timeout: 10,
		max_lifetime: 1800
	};
}

const databaseUrl = env.DATABASE_URL;
if (!databaseUrl && !building) {
	throw new Error('DATABASE_URL is not set');
}

export const sqlClient = postgres(
	databaseUrl ?? 'postgres://127.0.0.1:5432/aevani_build',
	buildPostgresPoolOptions(env.DATABASE_POOL_MAX)
);

export const db = drizzle(sqlClient, { schema: { ...schema, ...lmsSchema, ...lmsRelations } });
