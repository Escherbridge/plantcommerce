export type LogLevel = 'info' | 'warn' | 'error';

const SERVICE_NAME = 'aevani-web';
const REDACTED_KEY_PATTERN = /token|secret|password|authorization|key|cookie|email/i;
const REDACTED_VALUE = '[REDACTED]';
const CIRCULAR_VALUE = '[CIRCULAR]';

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === 'bigint') return value.toString();
	if (typeof value !== 'object') return value;

	if (seen.has(value)) return CIRCULAR_VALUE;
	seen.add(value);

	try {
		if (value instanceof Error) {
			return {
				name: value.name,
				message: value.message
			};
		}
		if (value instanceof Date) {
			return value.toISOString();
		}
		if (Array.isArray(value)) {
			return value.map((item) => sanitizeValue(item, seen));
		}

		const output: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (REDACTED_KEY_PATTERN.test(key)) {
				output[key] = REDACTED_VALUE;
			} else {
				output[key] = sanitizeValue(entry, seen);
			}
		}
		return output;
	} finally {
		seen.delete(value);
	}
}

/** Return a shallow-safe, recursively redacted copy of log/alert fields. */
export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
	const seen = new WeakSet<object>();
	return sanitizeValue(fields, seen) as Record<string, unknown>;
}

/** Emit a single-line structured JSON log record with sensitive keys redacted. Never throws. */
export function logEvent(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
	try {
		const safeFields = fields ? redactFields(fields) : {};
		const record = JSON.stringify({
			timestamp: new Date().toISOString(),
			level,
			service: SERVICE_NAME,
			event,
			...safeFields
		});

		if (level === 'error') {
			console.error(record);
		} else if (level === 'warn') {
			console.warn(record);
		} else {
			console.info(record);
		}
	} catch {
		// Logging must never break request handling.
	}
}
