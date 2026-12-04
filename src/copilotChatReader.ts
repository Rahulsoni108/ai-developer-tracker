import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { completedCopilotResponseTimestamp, copilotRequestTimestamp, replayCopilotRequests } from './nativeCopilotSessionLog';

export interface CopilotReaderOptions {
	/** Absolute path to workspace chatSessions directory */
	chatSessionsDir: string;
	/** Epoch millisecond timestamp of assessment start; records prior to this are ignored */
	startTimestampMs?: number;
	/** Polling interval in ms (defaults to 1000) */
	pollIntervalMs?: number;
	/** Diagnostic event callback */
	onDiagnostic?: (diagnostic: CopilotReaderDiagnostic, error?: unknown) => void;
	/** Time provider for testing */
	now?: () => number;
}

export type CopilotReaderDiagnostic =
	| 'poll_started'
	| 'poll_completed'
	| 'directory_not_found'
	| 'file_read_error'
	| 'json_parse_error';

export interface CopilotPromptRecord {
	sessionId: string;
	requestId: string;
	text: string;
	timestampMs: number;
	source: 'copilot_prompt';
}

export interface CopilotResponseRecord {
	sessionId: string;
	requestId: string;
	responseId: string;
	text: string;
	timestampMs: number;
	source: 'copilot_response';
}

export interface CopilotReadBatch {
	ok: boolean;
	prompts: CopilotPromptRecord[];
	responses: CopilotResponseRecord[];
	latestTimestampMs: number;
}

/**
 * Extracts plain text from a Copilot message object or parts array.
 */
export function extractPromptText(message: unknown): string {
	if (!message) {
		return '';
	}
	if (typeof message === 'string') {
		return message.trim();
	}
	if (typeof message === 'object') {
		const obj = message as Record<string, unknown>;
		if (typeof obj.text === 'string' && obj.text.trim()) {
			return obj.text.trim();
		}
		if (Array.isArray(obj.parts)) {
			const parts: string[] = [];
			for (const part of obj.parts) {
				if (typeof part === 'string') {
					parts.push(part);
				} else if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
					parts.push((part as Record<string, unknown>).text as string);
				}
			}
			return parts.join('\n').trim();
		}
	}
	return '';
}

/**
 * Extracts accumulated text from Copilot response items.
 */
export function extractResponseText(responseItems: unknown): string {
	if (!responseItems) {
		return '';
	}
	if (typeof responseItems === 'string') {
		return responseItems.trim();
	}
	if (!Array.isArray(responseItems)) {
		return '';
	}

	const parts: string[] = [];
	for (const item of responseItems) {
		if (!item || typeof item !== 'object') {
			if (typeof item === 'string') {
				parts.push(item);
			}
			continue;
		}

		const obj = item as Record<string, unknown>;
		if (obj.kind !== undefined && obj.kind !== 'markdownContent') { continue; }
		if (typeof obj.value === 'string') {
			parts.push(obj.value);
		} else if (obj.value && typeof obj.value === 'object' && typeof (obj.value as Record<string, unknown>).value === 'string') {
			parts.push((obj.value as Record<string, unknown>).value as string);
		} else if (typeof obj.content === 'string') {
			parts.push(obj.content);
		} else if (obj.content && typeof obj.content === 'object' && typeof (obj.content as Record<string, unknown>).value === 'string') {
			parts.push((obj.content as Record<string, unknown>).value as string);
		} else if (typeof obj.text === 'string') {
			parts.push(obj.text);
		}
	}

	return parts.join('\n').trim();
}

/**
 * Reads and polls GitHub Copilot Chat session records from workspaceStorage/<id>/chatSessions/*.jsonl.
 */
export class CopilotChatReader {
	private readonly options: Required<Omit<CopilotReaderOptions, 'onDiagnostic'>> & {
		onDiagnostic?: (diagnostic: CopilotReaderDiagnostic, error?: unknown) => void;
	};

	private readonly seenRequestIds = new Set<string>();
	private readonly seenResponseIds = new Set<string>();
	private readonly fileVersions = new Map<string, string>();
	private pollTimer?: ReturnType<typeof setInterval>;
	private disposed = false;
	private polling = false;

	constructor(options: CopilotReaderOptions) {
		const nowFn = options.now ?? (() => Date.now());
		this.options = {
			chatSessionsDir: options.chatSessionsDir,
			startTimestampMs: options.startTimestampMs ?? nowFn(),
			pollIntervalMs: Math.max(10, options.pollIntervalMs ?? 1000),
			now: nowFn,
			onDiagnostic: options.onDiagnostic
		};
	}

	/**
	 * Starts interval polling of the chatSessions directory.
	 */
	start(onBatch: (batch: CopilotReadBatch) => void | Promise<void>, current = () => true): void {
		if (this.disposed || this.pollTimer) {
			return;
		}

		const interval = this.options.pollIntervalMs;
		this.pollTimer = setInterval(async () => {
			if (!current()) { this.stop(); return; }
			if (this.polling || this.disposed) {
				return;
			}
			this.polling = true;
			try {
				const batch = await this.readOnce();
				if (batch.prompts.length > 0 || batch.responses.length > 0) {
					await onBatch(batch);
				}
			} catch (err) {
				this.options.onDiagnostic?.('file_read_error', err);
			} finally {
				this.polling = false;
			}
		}, interval);
	}

	/**
	 * Stops polling.
	 */
	stop(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
	}

	/**
	 * Releases resources and stops polling.
	 */
	dispose(): void {
		this.disposed = true;
		this.stop();
		this.fileVersions.clear();
		this.seenRequestIds.clear();
		this.seenResponseIds.clear();
	}

	/**
	 * Performs a single read pass across all *.jsonl files in chatSessions directory.
	 */
	async readOnce(): Promise<CopilotReadBatch> {
		const failed = { ok: false, prompts: [], responses: [], latestTimestampMs: 0 };
		if (this.disposed) {
			return failed;
		}

		this.options.onDiagnostic?.('poll_started');
		let files: string[];
		try {
			files = await readdir(this.options.chatSessionsDir);
		} catch (error) {
			this.options.onDiagnostic?.('directory_not_found', error);
			return failed;
		}

		const jsonlFiles = files.filter(f => f.endsWith('.jsonl'));
		const newPrompts: CopilotPromptRecord[] = [];
		const newResponses: CopilotResponseRecord[] = [];
		let latestTimestamp = 0;
		let ok = true;

		for (const filename of jsonlFiles) {
			if (this.disposed) { return failed; }
			const fullPath = join(this.options.chatSessionsDir, filename);

			let fileStat;
			try {
				fileStat = await stat(fullPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					ok = false;
					this.options.onDiagnostic?.('file_read_error', error);
				}
				continue;
			}

			const version = fileStat.mtimeMs + ':' + fileStat.size;
			if (this.fileVersions.get(fullPath) === version) {
				// File hasn't changed since last read
				continue;
			}

			try {
				const fileContent = await readFile(fullPath, 'utf8');
				this.fileVersions.set(fullPath, version);

				const { prompts, responses } = this.parseSessionFile(filename, fileContent);
				for (const prompt of prompts) {
					newPrompts.push(prompt);
					if (prompt.timestampMs > latestTimestamp) {
						latestTimestamp = prompt.timestampMs;
					}
				}
				for (const response of responses) {
					newResponses.push(response);
					if (response.timestampMs > latestTimestamp) {
						latestTimestamp = response.timestampMs;
					}
				}
			} catch (error) {
				ok = false;
				this.options.onDiagnostic?.('file_read_error', error);
			}
		}

		if (ok) { this.options.onDiagnostic?.('poll_completed'); }
		return {
			ok,
			prompts: newPrompts,
			responses: newResponses,
			latestTimestampMs: latestTimestamp
		};
	}

	private parseSessionFile(filename: string, content: string): { prompts: CopilotPromptRecord[]; responses: CopilotResponseRecord[] } {
		const prompts: CopilotPromptRecord[] = [];
		const responses: CopilotResponseRecord[] = [];
		const lines = content.split('\n').slice(0, -1);
		let sessionId: string;
		let requests: ReturnType<typeof replayCopilotRequests>;
		try {
			const initial = JSON.parse(lines.shift() ?? 'null');
			if (!initial && !lines.length) { return { prompts, responses }; }
			if (initial?.kind !== 0 || !Array.isArray(initial.v?.requests)) { throw new Error('Invalid Copilot chat snapshot'); }
			sessionId = typeof initial.v.sessionId === 'string' && initial.v.sessionId ? initial.v.sessionId : filename.replace(/\.jsonl$/, '');
			requests = replayCopilotRequests(initial.v.requests, lines);
		} catch (error) {
			this.options.onDiagnostic?.('json_parse_error', error);
			return { prompts, responses };
		}

		for (const request of requests) {
			const promptTimestamp = copilotRequestTimestamp(request, this.options.startTimestampMs);
			if (promptTimestamp === undefined) { continue; }
			const requestId = typeof request.requestId === 'string' && request.requestId ? request.requestId : `${sessionId}_${promptTimestamp}`;
			const key = JSON.stringify([sessionId, requestId]);
			const promptText = extractPromptText(request.message);
			if (promptText && !this.seenRequestIds.has(key)) {
				this.seenRequestIds.add(key);
				prompts.push({ sessionId, requestId, text: promptText, timestampMs: promptTimestamp, source: 'copilot_prompt' });
			}

			const responseTimestamp = completedCopilotResponseTimestamp(request, promptTimestamp);
			if (responseTimestamp === undefined || this.seenResponseIds.has(key)) { continue; }
			const responseText = extractResponseText(request.response);
			if (!responseText.trim()) { continue; }
			const responseId = typeof request.responseId === 'string' && request.responseId ? request.responseId : `${requestId}_response`;
			this.seenResponseIds.add(key);
			responses.push({ sessionId, requestId, responseId, text: responseText, timestampMs: responseTimestamp, source: 'copilot_response' });
		}

		return { prompts, responses };
	}
}
