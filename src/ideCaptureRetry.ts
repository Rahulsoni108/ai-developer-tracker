import { setTimeout as wait } from 'node:timers/promises';

export const IDE_RETRY_LIMIT = 3;
export class RetryableIdeReadError extends Error {}

export function isRetryableIdeReadError(error: unknown): boolean {
	if (error instanceof RetryableIdeReadError) { return true; }
	if (!(error instanceof Error)) { return false; }
	const { code, errcode } = error as NodeJS.ErrnoException & { errcode?: number };
	if (code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number') {
		const primary = errcode & 255;
		return primary === 5 || primary === 6; // SQLITE_BUSY and SQLITE_LOCKED, including extended codes.
	}
	return code === 'ENOENT' || code === 'EBUSY' || code === 'EAGAIN' || code === 'EINTR';
}

export async function retryIdeDiscovery<T>(
	read: () => Promise<T>, retryable: (result: T) => boolean, current: () => boolean, pauseMs = 1000
): Promise<T | undefined> {
	for (let attempt = 0; current(); attempt++) {
		const result = await read();
		if (!current()) { return undefined; }
		if (attempt === IDE_RETRY_LIMIT || !retryable(result)) { return result; }
		await wait(pauseMs);
	}
	return undefined;
}
