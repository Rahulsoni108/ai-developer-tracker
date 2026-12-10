import { createHash } from 'node:crypto';
import { O_NOFOLLOW, O_RDONLY } from 'node:constants';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { NativeIdeProvider, NativeSessionIdentity } from './assessmentNativeSession';
import { RetryableIdeReadError } from './ideCaptureRetry';
import { readCopilotMessages } from './nativeCopilotSessionLog';

export interface NativeIdeMessage {
	id: string;
	role: 'prompt' | 'response';
	timestampMs: number;
	text: string;
}

export interface NativeIdeChat {
	provider: NativeIdeProvider;
	identity: NativeSessionIdentity;
	updatedAt: number;
	read(sinceMs: number): Promise<NativeIdeMessage[]>;
}

const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_CANDIDATES = 20;
const MAX_COPILOT_BYTES = 8 * 1024 * 1024;
const MAX_CURSOR_MESSAGES = 2048;
const MAX_CURSOR_HEADER_CHUNKS = 256;
const MAX_CURSOR_HEADER_CHUNK_SIZE = 256;

async function localFile(path: string) {
	const stat = await lstat(path);
	if (!stat.isFile() || await realpath(path) !== resolve(path)) { throw new Error('Chat storage is not a regular local file'); }
	return stat;
}

function sourceIdentity(provider: NativeIdeProvider, id: string, workspaceId: string, storageFingerprint: string, createdMs: number): NativeSessionIdentity {
	const createdAt = new Date(createdMs).toISOString();
	const digest = createHash('sha256').update(JSON.stringify([workspaceId, storageFingerprint, id, createdAt])).digest('hex');
	return { sourceSessionId: id, workspaceId, createdAt, sourceFileReference: provider + '-file:' + digest };
}

export async function cursorChats(dbPath: string, storageWorkspaceId: string, workspaceId: string): Promise<NativeIdeChat[]> {
	const file = await localFile(dbPath);
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		// The discovery query projects only metadata. Chat bodies are read after exact-session approval.
		const rows = db.prepare(`SELECT composerId, createdAt, lastUpdatedAt FROM composerHeaders
			WHERE workspaceId = ? AND isArchived = 0 AND isSubagent = 0 ORDER BY lastUpdatedAt DESC LIMIT ?`)
			.all(storageWorkspaceId, MAX_CANDIDATES);
		return rows.flatMap(({ composerId, createdAt, lastUpdatedAt }) => {
			if (typeof composerId !== 'string' || !SESSION_ID.test(composerId) || !validTime(createdAt) || !validTime(lastUpdatedAt)) { return []; }
			const identity = sourceIdentity('cursor', composerId, workspaceId, storageWorkspaceId, createdAt);
			return [{ provider: 'cursor', identity, updatedAt: lastUpdatedAt, read: async (sinceMs: number) => {
				const current = await localFile(dbPath);
				if (current.dev !== file.dev || current.ino !== file.ino) { throw new Error('Cursor store changed'); }
				const reader = new DatabaseSync(dbPath, { readOnly: true });
				try {
					reader.exec('BEGIN');
					const header = reader.prepare(`SELECT 1 FROM composerHeaders WHERE composerId = ? AND workspaceId = ?
						AND createdAt = ? AND isArchived = 0 AND isSubagent = 0`).get(composerId, storageWorkspaceId, createdAt);
					if (!header) { throw new Error('Cursor chat cannot be verified'); }
					return readCursorMessages(reader, composerId, sinceMs);
				} finally { reader.close(); }
			} }];
		});
	} finally { db.close(); }
}

function readCursorMessages(reader: DatabaseSync, chatId: string, sinceMs: number): NativeIdeMessage[] {
	const storeKey = 'composerData:' + chatId;
	const state = reader.prepare(`SELECT json_extract(value, '$.generatingBubbleIds') AS generating,
		json_extract(value, '$.status') AS status, json_type(value, '$.fullConversationHeadersOnly') AS headers,
		json_type(value, '$.headerLog') AS headerLog, json_extract(value, '$.headerLog.chunkSize') AS chunkSize,
		json_extract(value, '$.headerLog.chunkCount') AS chunkCount, json_extract(value, '$.headerLog.count') AS headerCount
		FROM cursorDiskKV WHERE key = ?`).get(storeKey);
	const generating: unknown = typeof state?.generating === 'string' ? JSON.parse(state.generating) : undefined;
	if (!state || !Array.isArray(generating) || generating.some(id => typeof id !== 'string')) {
		throw new Error('Cursor chat cannot be verified');
	}
	let headerSource = "SELECT key, json_extract(value, '$.fullConversationHeadersOnly') AS headers FROM cursorDiskKV WHERE key = ?";
	let headerKeys = [storeKey];
	if (state.headerLog === 'object') {
		const { chunkSize, chunkCount, headerCount } = state;
		if (typeof chunkSize !== 'number' || !Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CURSOR_HEADER_CHUNK_SIZE
			|| typeof headerCount !== 'number' || !Number.isSafeInteger(headerCount) || headerCount < 0
			|| typeof chunkCount !== 'number' || chunkCount !== Math.ceil(headerCount / chunkSize) || chunkCount > MAX_CURSOR_HEADER_CHUNKS) {
			throw new Error('Cursor chat header log cannot be verified');
		}
		if (!chunkCount) { return []; }
		// Use only the declared chunks of the selected chat, in the same snapshot as its bubbles.
		headerKeys = Array.from({ length: chunkCount }, (_, index) => `composerConvHeaders:${chatId}:${String(index).padStart(6, '0')}`);
		const placeholders = headerKeys.map(() => '?').join(', ');
		const chunks = reader.prepare(`SELECT json_type(value) AS kind, json_array_length(value) AS entries
			FROM cursorDiskKV WHERE key IN (${placeholders}) ORDER BY key`).all(...headerKeys);
		if (chunks.length !== chunkCount || chunks.some((chunk, index) =>
			chunk.kind !== 'array' || chunk.entries !== Math.min(chunkSize, headerCount - index * chunkSize))) {
			throw new RetryableIdeReadError('Cursor chat header log is incomplete');
		}
		headerSource = `SELECT key, value AS headers FROM cursorDiskKV WHERE key IN (${placeholders})`;
	} else if (state.headers !== 'array') {
		throw new Error('Cursor chat cannot be verified');
	}
	const bubbles = reader.prepare(`WITH header_chunks AS (${headerSource})
		SELECT json_extract(bubble.value, '$.bubbleId') AS id,
		json_extract(bubble.value, '$.type') AS role, json_extract(bubble.value, '$.createdAt') AS created,
		json_extract(h.value, '$.grouping.isRenderable') AS renderable, json_extract(h.value, '$.grouping.isSimulatedMsg') AS simulated,
		json_extract(h.value, '$.grouping.isKeptFinalAiVisibleOutsideWorkedForGroup') AS visibleReply,
		json_extract(h.value, '$.grouping.turnDurationMs') AS turnDuration, json_extract(h.value, '$.type') AS headerRole,
		substr(json_extract(bubble.value, '$.text'), 1, 24000) AS text
		FROM header_chunks chat, json_each(chat.headers) h
		JOIN cursorDiskKV bubble ON bubble.key = ? || json_extract(h.value, '$.bubbleId')
		WHERE json_extract(h.value, '$.createdAt') >= ?
		AND json_extract(bubble.value, '$.bubbleId') = json_extract(h.value, '$.bubbleId')
		ORDER BY chat.key, h.key LIMIT ?`)
		.all(...headerKeys, 'bubbleId:' + chatId + ':', new Date(sinceMs).toISOString(), MAX_CURSOR_MESSAGES + 1);
	if (bubbles.length > MAX_CURSOR_MESSAGES) { throw new Error('Cursor message limit reached'); }

	const messages: NativeIdeMessage[] = [];
	let turn: { id: string; reply?: NativeIdeMessage; completed: boolean; streaming: boolean } | undefined;
	for (const { id, role, headerRole, created, renderable, simulated, visibleReply, turnDuration, text } of bubbles) {
		const timestampMs = typeof created === 'string' ? Date.parse(created) : NaN;
		// Segmented replies add a suffix to the UUID. Keep the full ID for the streaming check.
		const eligible = typeof id === 'string' && SESSION_ID.test(role === 2 ? id.replace(/\/s:\d{1,6}$/, '') : id)
			&& validTime(timestampMs) && timestampMs > sinceMs
			&& role === headerRole && renderable === 1 && !simulated;
		if (headerRole === 1) {
			if (turn?.reply && turn.completed && !turn.streaming) { messages.push(turn.reply); }
			turn = undefined;
			if (eligible && typeof id === 'string' && typeof text === 'string' && text.trim()) {
				turn = { id, completed: false, streaming: false };
				messages.push({ id, role: 'prompt', text, timestampMs });
			}
		} else if (turn && role === 2 && eligible) {
			turn.streaming ||= generating.includes(id);
			if (visibleReply === 1 && typeof text === 'string' && text.trim()) {
				turn.reply = { id: turn.id, role: 'response', text, timestampMs };
				turn.completed ||= typeof turnDuration === 'number' && Number.isFinite(turnDuration) && turnDuration >= 0;
			}
		}
	}
	// Current Cursor stores text in separate bubbles. The generation's status or its
	// recorded turn duration verifies completion, and only visible reply text is retained.
	if (turn?.reply && state.status === 'completed' && !generating.length) { messages.push(turn.reply); }
	return messages;
}

export async function copilotChats(directory: string, workspaceId: string): Promise<NativeIdeChat[]> {
	if (await realpath(directory) !== resolve(directory)) { throw new Error('Copilot storage path changed'); }
	const files = await readdir(directory, { withFileTypes: true });
	const candidates = await Promise.all(files.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')
		&& SESSION_ID.test(entry.name.slice(0, -6))).map(async entry => {
		const path = join(directory, entry.name);
		try {
			const file = await localFile(path);
			if (!validTime(Math.floor(file.birthtimeMs)) || !file.size || file.size > MAX_COPILOT_BYTES) { return undefined; }
			const id = entry.name.slice(0, -6);
			const identity = sourceIdentity('copilot', id, workspaceId, directory, Math.floor(file.birthtimeMs));
			let chatCreation: number | undefined;
			return { provider: 'copilot', identity, updatedAt: file.mtimeMs, read: async (sinceMs: number) => {
				await localFile(path);
				const handle = await open(path, O_RDONLY | O_NOFOLLOW);
				try {
					const current = await handle.stat();
					if (!current.isFile() || current.ino !== file.ino || current.dev !== file.dev || current.size > MAX_COPILOT_BYTES) {
						throw new Error('Copilot chat file changed');
					}
					const buffer = Buffer.alloc(current.size);
					const { bytesRead } = await handle.read({ buffer, length: buffer.length, position: 0 });
					if (bytesRead !== buffer.length) { throw new RetryableIdeReadError('Copilot chat file changed during read'); }
					const { createdAt, messages } = readCopilotMessages(buffer.toString('utf8'), id, sinceMs);
					if (chatCreation !== undefined && chatCreation !== createdAt) { throw new Error('Copilot chat identity changed'); }
					chatCreation = createdAt;
					return messages;
				} finally { await handle.close(); }
			} } satisfies NativeIdeChat;
		} catch { return undefined; }
	}));
	return candidates.filter(entry => entry !== undefined).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CANDIDATES);
}

export function validTime(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
}
