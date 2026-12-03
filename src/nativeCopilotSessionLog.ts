import type { NativeIdeMessage } from './nativeIdeChatSources';

const MAX_REQUESTS = 2048;
const MAX_TEXT = 24000;
const COMPLETE = 1;
const REQUEST_FIELDS = new Set(['message', 'timestamp', 'response', 'responseId', 'responseTimestamp', 'modelState', 'result', 'responseErrorDetails',
	'isHidden', 'hiddenFromTranscript', 'requestHiddenFromTranscript', 'isSystemInitiated', 'isCanceled']);

type Data = Record<string, unknown>;
function object(value: unknown): Data | undefined {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
}

function updateArray(items: unknown[], mutation: Data): unknown[] {
	const start = mutation.i ?? items.length;
	if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 || start > items.length
		|| mutation.v !== undefined && !Array.isArray(mutation.v)) { throw new Error('Invalid Copilot array mutation'); }
	return items.slice(0, start).concat(mutation.v ?? []);
}

function markdown(part: unknown): string {
	if (typeof part === 'string') { return part; }
	const item = object(part);
	const text = item?.kind === 'markdownContent' ? object(item.content)?.value : item?.kind === undefined ? item?.value : undefined;
	return typeof text === 'string' ? text : '';
}

export function replayCopilotRequests(requests: unknown[], lines: readonly string[]): Data[] {
	if (requests.length > MAX_REQUESTS) { throw new Error('Copilot request limit reached'); }
	for (const line of lines) {
		if (!line.trim()) { continue; }
		const mutation = object(JSON.parse(line));
		if (!mutation || mutation.kind === 0) { throw new Error('Invalid Copilot mutation'); }
		const key = mutation.k;
		if (!Array.isArray(key) || key[0] !== 'requests') { continue; }
		if (key.length === 1) {
			if (mutation.kind === 2) { requests = updateArray(requests, mutation); }
			else if (mutation.kind === 1 && Array.isArray(mutation.v)) { requests = mutation.v; }
			else { throw new Error('Invalid Copilot request array'); }
		} else if (Number.isSafeInteger(key[1]) && key[1] >= 0 && key[1] < requests.length) {
			if (key.length === 2 && mutation.kind === 1) { requests[key[1]] = mutation.v; continue; }
			const request = object(requests[key[1]]);
			const field = key[2];
			if (!request || !REQUEST_FIELDS.has(field)) { continue; }
			if (key.length === 3 && mutation.kind === 1) { request[field] = mutation.v; }
			if (key.length === 3 && mutation.kind === 3) { delete request[field]; }
			if (key.length === 3 && field === 'response' && mutation.kind === 2) {
				request.response = updateArray(Array.isArray(request.response) ? request.response : [], mutation);
			}
			if (key.length === 4 && field === 'response' && mutation.kind === 1 && Array.isArray(request.response)
				&& Number.isSafeInteger(key[3]) && key[3] >= 0 && key[3] < request.response.length) { request.response[key[3]] = mutation.v; }
			if (key.length === 4 && field === 'message' && key[3] === 'text' && mutation.kind === 1) {
				request.message = { text: mutation.v };
			}
		}
		if (requests.length > MAX_REQUESTS) { throw new Error('Copilot request limit reached'); }
	}
	return requests.map(object).filter(request => request !== undefined);
}

function isTimestamp(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
}

export function copilotRequestTimestamp(request: Data, sinceMs: number): number | undefined {
	const timestamp = request.timestamp;
	return isTimestamp(timestamp) && timestamp > sinceMs && !request.isHidden && !request.hiddenFromTranscript
		&& !request.requestHiddenFromTranscript && !request.isSystemInitiated ? timestamp : undefined;
}

export function completedCopilotResponseTimestamp(request: Data, requestTimestamp: number): number | undefined {
	const state = object(request.modelState);
	if (state?.value !== COMPLETE || request.isCanceled || object(request.result)?.errorDetails || request.responseErrorDetails) { return undefined; }
	const timestamp = state.completedAt ?? request.responseTimestamp ?? requestTimestamp;
	return isTimestamp(timestamp) && timestamp >= requestTimestamp ? timestamp : undefined;
}

export function readCopilotMessages(text: string, expectedId: string, sinceMs: number): { createdAt: number; messages: NativeIdeMessage[] } {
	// The editor may still be appending the last mutation.
	const lines = text.split('\n').slice(0, -1);
	const initial = object(JSON.parse(lines.shift() ?? 'null'));
	const session = object(initial?.v);
	const createdAt = session?.creationDate;
	if (initial?.kind !== 0 || !session || session.sessionId !== expectedId || (session.version !== 2 && session.version !== 3)
		|| !isTimestamp(createdAt) || !Array.isArray(session.requests)) {
		throw new Error('Copilot session cannot be verified');
	}
	const messages: NativeIdeMessage[] = [];
	for (const request of replayCopilotRequests(session.requests, lines)) {
		const timestampMs = copilotRequestTimestamp(request, sinceMs);
		const id = request.requestId;
		if (timestampMs === undefined || typeof id !== 'string' || !id || id.length > 128) { continue; }
		const prompt = typeof request.message === 'string' ? request.message : object(request.message)?.text;
		if (typeof prompt === 'string' && prompt.trim()) {
			messages.push({ id, role: 'prompt', text: prompt.slice(0, MAX_TEXT), timestampMs });
		}
		const completedAt = completedCopilotResponseTimestamp(request, timestampMs);
		if (completedAt === undefined) { continue; }
		const reply = Array.isArray(request.response) ? request.response.map(markdown).filter(Boolean).join('') : markdown(request.response);
		if (reply.trim()) {
			messages.push({ id, role: 'response', text: reply.slice(0, MAX_TEXT), timestampMs: completedAt });
		}
	}
	return { createdAt, messages };
}
