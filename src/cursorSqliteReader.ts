import { DatabaseSync } from 'node:sqlite';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export interface CursorReaderOptions {
	/** Absolute path to workspace state.vscdb */
	stateDbPath: string;
	/** Epoch millisecond timestamp of assessment start; records prior to this are ignored */
	startTimestampMs?: number;
	/** Optional path to globalStorage/state.vscdb for enriched bubble responses */
	globalStorageDbPath?: string;
	/** Polling interval in ms (defaults to 1000) */
	pollIntervalMs?: number;
	/** Diagnostic event callback */
	onDiagnostic?: (diagnostic: CursorReaderDiagnostic, error?: unknown) => void;
	/** Time provider for testing */
	now?: () => number;
}

export type CursorReaderDiagnostic =
	| 'poll_started'
	| 'poll_completed'
	| 'db_not_found'
	| 'db_busy'
	| 'db_error'
	| 'json_parse_error';

export interface CursorPromptRecord {
	index: number;
	text: string;
	commandType?: number;
	timestampMs: number;
	source: 'cursor_prompt';
}

export interface CursorGenerationRecord {
	generationUUID: string;
	unixMs: number;
	type: string;
	textDescription: string;
	responseSnippet?: string;
	source: 'cursor_generation';
}

export interface CursorReadBatch {
	ok: boolean;
	prompts: CursorPromptRecord[];
	generations: CursorGenerationRecord[];
	latestTimestampMs: number;
}

interface RawGeneration {
	unixMs?: number;
	generationUUID?: string;
	type?: string;
	textDescription?: string;
}

interface RawPrompt {
	text: string;
	commandType?: number;
}

function isPrompt(value: unknown): value is RawPrompt {
	if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string') { return false; }
	return !('commandType' in value) || (typeof value.commandType === 'number' && Number.isFinite(value.commandType));
}

// Find the longest old suffix that matches the new prefix in linear time.
function retainedPromptCount(previous: readonly string[], current: readonly string[]): number {
	const prefixLengths = new Array<number>(current.length).fill(0);
	for (let index = 1; index < current.length; index++) {
		let length = prefixLengths[index - 1];
		while (length && current[length] !== current[index]) { length = prefixLengths[length - 1]; }
		prefixLengths[index] = length + Number(current[length] === current[index]);
	}
	let retained = 0;
	for (const fingerprint of previous) {
		while (retained && current[retained] !== fingerprint) { retained = prefixLengths[retained - 1]; }
		if (current[retained] === fingerprint) { retained++; }
	}
	return retained;
}

/**
 * Reads Cursor IDE prompts and generations from the workspace's local SQLite database.
 * Operates in read-only mode to prevent interference with Cursor's own processes.
 */
export class CursorSqliteReader {
	private readonly options: Required<Omit<CursorReaderOptions, 'globalStorageDbPath' | 'onDiagnostic'>> & {
		globalStorageDbPath?: string;
		onDiagnostic?: (diagnostic: CursorReaderDiagnostic, error?: unknown) => void;
	};

	private readonly seenGenerationUUIDs = new Set<string>();
	private promptBaseline?: string[] | 'rebaseline';
	private promptDatabase?: string;
	private pollTimer?: ReturnType<typeof setInterval>;
	private disposed = false;
	private polling = false;

	constructor(options: CursorReaderOptions) {
		const nowFn = options.now ?? (() => Date.now());
		this.options = {
			stateDbPath: options.stateDbPath,
			startTimestampMs: options.startTimestampMs ?? nowFn(),
			pollIntervalMs: Math.max(10, options.pollIntervalMs ?? 1000),
			globalStorageDbPath: options.globalStorageDbPath,
			onDiagnostic: options.onDiagnostic,
			now: nowFn
		};
	}

	/**
	 * Perform a single read from state.vscdb and return newly discovered prompts and generations.
	 */
	async readOnce(): Promise<CursorReadBatch> {
		const failed = { ok: false, prompts: [], generations: [], latestTimestampMs: this.options.startTimestampMs };
		if (this.disposed) {
			return failed;
		}

		this.options.onDiagnostic?.('poll_started');

		// Ensure file exists before attempting to open
		let databaseId: string;
		try {
			const s = await stat(this.options.stateDbPath);
			if (!s.isFile()) {
				this.options.onDiagnostic?.('db_not_found');
				return failed;
			}
			databaseId = s.dev + ':' + s.ino;
		} catch (err) {
			this.options.onDiagnostic?.('db_not_found', err);
			return failed;
		}
		if (this.disposed) { return failed; }

		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(this.options.stateDbPath, { readOnly: true });

			const rawPromptsJson = this.queryItemTableValue(db, 'aiService.prompts');
			const rawGenerationsJson = this.queryItemTableValue(db, 'aiService.generations');

			const newGenerations: CursorGenerationRecord[] = [];
			let latestTimestamp = this.options.startTimestampMs;

			// 1. Process aiService.generations
			if (rawGenerationsJson) {
				try {
					const parsedGens = JSON.parse(rawGenerationsJson) as RawGeneration[];
					if (Array.isArray(parsedGens)) {
						for (const gen of parsedGens) {
							if (!gen || typeof gen.generationUUID !== 'string' || typeof gen.unixMs !== 'number') {
								continue;
							}
							if (gen.unixMs < this.options.startTimestampMs) {
								continue; // Skip historical records created prior to assessment start
							}
							if (this.seenGenerationUUIDs.has(gen.generationUUID)) {
								continue; // Skip already processed generations
							}

							this.seenGenerationUUIDs.add(gen.generationUUID);
							if (gen.unixMs > latestTimestamp) {
								latestTimestamp = gen.unixMs;
							}

							newGenerations.push({
								generationUUID: gen.generationUUID,
								unixMs: gen.unixMs,
								type: gen.type ?? 'composer',
								textDescription: typeof gen.textDescription === 'string' ? gen.textDescription : '',
								source: 'cursor_generation'
							});
						}
					}
				} catch (parseErr) {
					this.options.onDiagnostic?.('json_parse_error', parseErr);
				}
			}

			if (this.promptDatabase && this.promptDatabase !== databaseId) { this.promptBaseline = 'rebaseline'; }
			this.promptDatabase = databaseId;
			const newPrompts = this.readPrompts(rawPromptsJson);
			if (newPrompts?.length) { latestTimestamp = Math.max(latestTimestamp, newPrompts[0].timestampMs); }

			if (newPrompts) { this.options.onDiagnostic?.('poll_completed'); }

			return {
				ok: newPrompts !== undefined,
				prompts: newPrompts ?? [],
				generations: newGenerations,
				latestTimestampMs: latestTimestamp
			};
		} catch (err: unknown) {
			const msg = String(err);
			if (msg.includes('busy') || msg.includes('locked')) {
				this.options.onDiagnostic?.('db_busy', err);
			} else {
				this.options.onDiagnostic?.('db_error', err);
			}
			return failed;
		} finally {
			if (db) {
				try {
					db.close();
				} catch {
					// ignore closing error
				}
			}
		}
	}

	private readPrompts(raw: string | undefined): CursorPromptRecord[] | undefined {
		const previous = this.promptBaseline;
		if (raw === undefined) {
			if (!previous) { this.promptBaseline = []; }
			else if (previous !== 'rebaseline' && previous.length) { this.promptBaseline = 'rebaseline'; }
			return [];
		}

		let prompts: RawPrompt[];
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!Array.isArray(parsed) || !parsed.every(isPrompt)) { throw new Error('Invalid Cursor prompt snapshot'); }
			prompts = parsed;
		} catch (error) {
			this.promptBaseline = 'rebaseline';
			this.options.onDiagnostic?.('json_parse_error', error);
			return undefined;
		}

		const current = prompts.map(({ text, commandType }) => createHash('sha256').update(JSON.stringify([text, commandType])).digest('hex'));
		this.promptBaseline = current;
		if (!previous || previous === 'rebaseline' || current.every((fingerprint, index) => fingerprint === previous[index])) { return []; }
		const retained = retainedPromptCount(previous, current);
		if (previous.length && !retained) { return []; }

		// A dropped entry appearing past the overlap could be restored history.
		const dropped = new Set(previous.slice(0, previous.length - retained));
		const timestampMs = this.options.now();
		return prompts.slice(retained).flatMap(({ text, commandType }, offset) =>
			dropped.has(current[retained + offset]) ? [] : [{ index: retained + offset, text, commandType, timestampMs, source: 'cursor_prompt' }]);
	}

	private queryItemTableValue(db: DatabaseSync, key: string): string | undefined {
		const stmt = db.prepare('SELECT value FROM ItemTable WHERE key = ? LIMIT 1');
		const row = stmt.get(key) as { value?: string } | undefined;
		return row?.value;
	}

	/**
	 * Starts interval polling. Safe against concurrent poll overlapping.
	 */
	startPolling(callback: (batch: CursorReadBatch) => void | Promise<void>, current = () => true): void {
		if (this.disposed || this.pollTimer) {
			return;
		}

		this.pollTimer = setInterval(async () => {
			if (!current()) { this.stopPolling(); return; }
			if (this.polling || this.disposed) {
				return;
			}
			this.polling = true;
			try {
				const batch = await this.readOnce();
				if (batch.prompts.length > 0 || batch.generations.length > 0) {
					await callback(batch);
				}
			} catch (err) {
				this.options.onDiagnostic?.('db_error', err);
			} finally {
				this.polling = false;
			}
		}, this.options.pollIntervalMs);
	}

	/**
	 * Stop active polling interval.
	 */
	stopPolling(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
	}

	/**
	 * Dispose the reader.
	 */
	dispose(): void {
		this.disposed = true;
		this.stopPolling();
	}

	isDisposed(): boolean {
		return this.disposed;
	}
}
