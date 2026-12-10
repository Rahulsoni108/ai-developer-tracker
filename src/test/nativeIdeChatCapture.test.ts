import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RecordingController } from '../recording';
import { NativeIdeChatCapture } from '../nativeIdeChatCapture';
import { IDE_RETRY_LIMIT } from '../ideCaptureRetry';
import { cursorChats, copilotChats, type NativeIdeChat } from '../nativeIdeChatSources';
import { readCopilotMessages } from '../nativeCopilotSessionLog';
import { validateEvent, type TrackerEvent } from '../eventSchema';

const workspaceId = 'a'.repeat(64);
const start = Date.parse('2030-01-01T10:00:00.000Z');
const line = (value: object) => JSON.stringify(value) + '\n';

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

suite('Native IDE chat capture', () => {
	let temporary: string;
	setup(async () => { temporary = await mkdtemp(join(await realpath(tmpdir()), 'assessment-native-ide-')); });
	teardown(async () => { await rm(temporary, { recursive: true, force: true }); });

	test('Copilot’s verified log excludes untimed turns and failed or cancelled completed-marked replies', () => {
		const sessionId = randomUUID();
		const request = (requestId: string, timestamp: number | undefined, fields = {}) => ({
			requestId, timestamp, message: requestId, response: [{ value: 'visible answer' }],
			modelState: { value: 1, completedAt: start + 20 }, ...fields
		});
		const entries = [line({ kind: 0, v: { sessionId, version: 3, creationDate: start - 100, requests: [
			request('untimed', undefined), request('historical', start - 1),
			request('failed', start + 1), request('cancelled', start + 2),
			request('valid', start + 3)
		] } }), line({ kind: 1, k: ['requests', 2, 'result'], v: { errorDetails: { message: 'Synthetic failure' } } }),
		line({ kind: 1, k: ['requests', 3, 'result'], v: { errorDetails: { code: 'canceled' } } })];
		assert.deepEqual(readCopilotMessages(entries.join(''), sessionId, start).messages.map(message => [message.id, message.role, message.timestampMs]), [
			['failed', 'prompt', start + 1], ['cancelled', 'prompt', start + 2],
			['valid', 'prompt', start + 3], ['valid', 'response', start + 20]
		]);
	});

	test('a pending first read cannot block a new connection or replace it after Stop', async () => {
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		const notices: string[] = [];
		const { promise: entered, resolve: enter } = deferred();
		const { promise: release, resolve } = deferred();
		const makeChat = (read: NativeIdeChat['read']): NativeIdeChat => {
			const id = randomUUID();
			return { provider: 'copilot', updatedAt: start,
				identity: { sourceSessionId: id, workspaceId, sourceFileReference: 'copilot-file:' + id, createdAt: new Date(start).toISOString() },
				read };
		};
		const old = makeChat(async () => { enter(); await release; return []; });
		const fresh = makeChat(async () => []);
		const capture = new NativeIdeChatCapture(recording, { write: async () => assert.fail(), flush: async () => {} },
			{ permits: () => true, enrollNative: async () => new Date(start).toISOString() }, (_, state) => notices.push(state), () => start);
		try {
			await recording.start();
			const previousId = recording.sessionId!;
			const pending = capture.connect(previousId, old, async () => true);
			await entered;
			recording.stop();
			assert.deepEqual(capture.getApprovals(previousId, 'copilot'), []);
			await recording.start();
			const currentId = recording.sessionId!;
			await capture.connect(currentId, fresh, async () => true);
			assert.deepEqual(capture.getApprovals(currentId, 'copilot'), [{ sourceSessionId: fresh.identity.sourceSessionId, workspaceId }]);
			resolve();
			await pending;
			assert.deepEqual(notices, ['initializing', 'initializing', 'ready']);
			assert.deepEqual(capture.getApprovals(currentId, 'copilot'), [{ sourceSessionId: fresh.identity.sourceSessionId, workspaceId }]);
		} finally { resolve(); capture.dispose(); recording.dispose(); }
	});

	test('a delayed cancelled preparation cannot clear the next recording’s approved chat', async () => {
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		const { promise: entered, resolve: enter } = deferred();
		const { promise: release, resolve } = deferred();
		let preparations = 0;
		const blocker = recording.addLifecycleListener({
			prepare: async () => { if (++preparations === 1) { enter(); await release; } },
			started: () => {}, stopped: () => {}, cancelled: () => {}
		});
		const sourceSessionId = randomUUID();
		const chat: NativeIdeChat = { provider: 'cursor', updatedAt: start, read: async () => [],
			identity: { sourceSessionId, workspaceId, sourceFileReference: 'cursor-file:' + 'b'.repeat(64), createdAt: new Date(start).toISOString() } };
		const capture = new NativeIdeChatCapture(recording, { write: async () => assert.fail(), flush: async () => {} },
			{ permits: () => true, enrollNative: async () => new Date(start).toISOString() }, () => {}, () => start);
		try {
			const previous = recording.start();
			await entered;
			recording.stop();
			await recording.start();
			const currentId = recording.sessionId!;
			await capture.connect(currentId, chat, async () => true);
			resolve();
			await previous;
			assert.deepEqual(capture.getApprovals(currentId, 'cursor'), [{ sourceSessionId, workspaceId }]);
		} finally { resolve(); capture.dispose(); blocker.dispose(); recording.dispose(); }
	});

	test('the next recording can poll while a previous poll drains and the stale result writes nothing', async () => {
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		const { promise: entered, resolve: enter } = deferred();
		const { promise: release, resolve } = deferred();
		let now = start;
		let reads = 0;
		const chat = (name: string, read: NativeIdeChat['read']): NativeIdeChat => ({
			provider: 'copilot', updatedAt: start, read,
			identity: { sourceSessionId: name, workspaceId, sourceFileReference: 'copilot-file:' + name, createdAt: new Date(start).toISOString() }
		});
		const old = chat('old', async () => {
			if (++reads === 1) { return []; }
			enter();
			await release;
			return [{ id: 'old-prompt', text: 'Stale synthetic prompt', role: 'prompt', timestampMs: start + 1 }];
		});
		const fresh = chat('fresh', async () => [{ id: 'fresh-prompt', text: 'Current synthetic prompt', role: 'prompt', timestampMs: start + 2 }]);
		const events: TrackerEvent[] = [];
		const capture = new NativeIdeChatCapture(recording, { write: async event => { events.push(event); }, flush: async () => {} },
			{ permits: () => true, enrollNative: async () => new Date(start).toISOString() }, () => {}, () => now);
		let previousPoll: Promise<void> | undefined;
		try {
			await recording.start();
			await capture.connect(recording.sessionId!, old, async () => true);
			previousPoll = capture.poll();
			await entered;
			capture.prepareStopForSubmission(recording.sessionId!);
			recording.stop();
			await recording.start();
			const id = recording.sessionId!;
			await capture.connect(id, fresh, async () => true);
			now = start + 3;
			await capture.poll();
			assert.deepEqual(events.map(event => [event.sessionId, event.sourceSessionId]), [[id, 'fresh']]);
			resolve();
			await previousPoll;
			assert.equal(events.length, 1);
		} finally { resolve(); await previousPoll; capture.dispose(); recording.dispose(); }
	});

	test('Stop & Submit cannot drain an accepted batch after provider permission is withdrawn', async () => {
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		const firstWrite = deferred();
		const releaseWrite = deferred();
		let allowed = true;
		let now = start;
		let writes = 0;
		const capture = new NativeIdeChatCapture(recording, { write: async () => {
			writes++; firstWrite.resolve(); await releaseWrite.promise;
		}, flush: async () => {} }, {
			permits: () => allowed, enrollNative: async () => new Date(start).toISOString()
		}, () => {}, () => now);
		const chat: NativeIdeChat = { provider: 'cursor', updatedAt: start,
			identity: { sourceSessionId: randomUUID(), workspaceId, sourceFileReference: 'cursor-file:' + 'b'.repeat(64), createdAt: new Date(start).toISOString() },
			read: async () => [
				{ id: 'turn', role: 'prompt', timestampMs: start + 1, text: 'Synthetic prompt' },
				{ id: 'turn', role: 'response', timestampMs: start + 2, text: 'Synthetic response' }
			] };
		let poll: Promise<void> | undefined;
		try {
			await recording.start();
			const id = recording.sessionId!;
			await capture.connect(id, chat, async () => true);
			now = start + 3;
			poll = capture.poll();
			await firstWrite.promise;
			allowed = false;
			capture.prepareStopForSubmission(id);
			recording.stop();
			assert.deepEqual(capture.getApprovals(id, 'cursor'), []);
			releaseWrite.resolve();
			await capture.flush(id);
			assert.equal(writes, 1);
		} finally { releaseWrite.resolve(); await poll; capture.dispose(); recording.dispose(); }
	});

	test('an approved Copilot chat recovers from a missing file without repeating events or confirmation', async () => {
		const chatId = randomUUID();
		const path = join(temporary, chatId + '.jsonl');
		const moved = path + '.tmp';
		await writeFile(path, line({ kind: 0, v: { version: 3, sessionId: chatId, creationDate: start - 10, requests: [] } }));
		const [chat] = await copilotChats(temporary, workspaceId);
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		const notices: string[] = [];
		const written: TrackerEvent[] = [];
		let now = start;
		let authorizations = 0;
		const prompt = (requestId: string) => line({ kind: 2, k: ['requests'], v: [
			{ requestId, timestamp: ++now, message: { text: 'Synthetic prompt' } }
		] });
		const capture = new NativeIdeChatCapture(recording, { write: async event => { written.push(event); }, flush: async () => {} },
			{ permits: () => true, enrollNative: async () => { authorizations++; return new Date(start).toISOString(); } },
			(_, state) => notices.push(state), () => now);
		try {
			await recording.start();
			const id = recording.sessionId!;
			await capture.connect(id, chat, async () => true);
			await appendFile(path, prompt('first'));
			await capture.poll();
			await rename(path, moved);
			await capture.poll();
			assert.equal(notices.at(-1), 'retrying');
			assert.deepEqual(capture.getApprovals(id, 'copilot'), []);
			await appendFile(moved, prompt('second'));
			await rename(moved, path);
			await capture.poll();
			assert.equal(notices.at(-1), 'recovered');
			assert.equal(authorizations, 1);
			assert.deepEqual(capture.getApprovals(id, 'copilot'), [{ sourceSessionId: chatId, workspaceId }]);
			assert.deepEqual(written.map(event => 'messageId' in event.payload ? event.payload.messageId : undefined), ['first', 'second']);
		} finally { capture.dispose(); recording.dispose(); }
	});

	for (const end of ['budget', 'permission'] as const) {
		test(`a temporarily locked Cursor chat stops retrying after ${end} ends`, async () => {
			const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
			let allowed = true;
			let reads = 0;
			const chat: NativeIdeChat = { provider: 'cursor', updatedAt: start,
				identity: { workspaceId, sourceSessionId: randomUUID(), sourceFileReference: 'cursor-file:' + 'b'.repeat(64), createdAt: new Date(start).toISOString() },
				read: async () => {
					if (++reads === 1) { return []; }
					throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
				}
			};
			const notices: string[] = [];
			const capture = new NativeIdeChatCapture(recording, { write: async () => assert.fail('Failed read emitted an event'), flush: async () => {} },
				{ permits: () => allowed, enrollNative: async () => new Date(start).toISOString() }, (_, state) => notices.push(state), () => start);
			try {
				await recording.start();
				const id = recording.sessionId!;
				await capture.connect(id, chat, async () => true);
				await capture.poll();
				assert.equal(notices.at(-1), 'retrying');
				if (end === 'permission') { allowed = false; }
				for (let poll = 0; poll < IDE_RETRY_LIMIT + 2; poll++) { await capture.poll(); }
				assert.equal(reads, end === 'budget' ? IDE_RETRY_LIMIT + 2 : 2);
				assert.deepEqual(notices, ['initializing', 'ready', 'retrying', 'interrupted']);
				assert.deepEqual(capture.getApprovals(id, 'cursor'), []);
			} finally { capture.dispose(); recording.dispose(); }
		});
	}

	test('a saved Copilot chat must read successfully before reconnect is ready', async () => {
		const id = randomUUID();
		const path = join(temporary, id + '.jsonl');
		await writeFile(path, line({ kind: 0, v: { version: 3, sessionId: id, creationDate: start - 10, requests: [] } }));
		const [chat] = await copilotChats(temporary, workspaceId);
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		await recording.start();
		const recordingId = recording.sessionId!;
		const notices: string[] = [];
		let approvals = 0;
		const capture = new NativeIdeChatCapture(recording, { write: async () => assert.fail('Empty chat emitted an event'), flush: async () => {} },
			{ permits: () => true, enrollNative: async (_, confirm) => {
				approvals++;
				return await confirm('Synthetic approval') ? new Date(start).toISOString() : undefined;
			} }, (_, state) => notices.push(state), () => start);
		try {
			await capture.connect(recordingId, chat, async () => true);
			assert.deepEqual(notices, ['initializing', 'ready']);
			await writeFile(path, 'broken-log\n');
			await capture.connect(recordingId, chat, async () => assert.fail('Existing consent should be reused'));
			assert.equal(approvals, 1);
			assert.deepEqual(notices, ['initializing', 'ready', 'initializing', 'interrupted']);
			assert.deepEqual(capture.getApprovals(recordingId, 'copilot'), []);
		} finally { capture.dispose(); recording.dispose(); }
	});

	test('a failed selection never reports ready and preserves the previously connected chat', async () => {
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		await recording.start();
		const id = recording.sessionId!;
		const notices: string[] = [];
		const capture = new NativeIdeChatCapture(recording, { write: async () => assert.fail('Empty chat emitted an event'), flush: async () => {} },
			{ permits: () => true, enrollNative: async () => new Date(start).toISOString() },
			(_, state) => notices.push(state), () => start);
		const chat = (reader: NativeIdeChat['read']): NativeIdeChat => ({
			provider: 'cursor', updatedAt: start,
			identity: { sourceSessionId: randomUUID(), workspaceId, createdAt: new Date(start).toISOString(), sourceFileReference: 'cursor-file:' + randomUUID() },
			read: reader
		});
		try {
			const readable = chat(async () => []);
			const unreadable = chat(async () => { throw new Error('Synthetic query failed'); });
			await capture.connect(id, unreadable, async () => true);
			assert.deepEqual(notices, ['initializing', 'unavailable']);
			assert.deepEqual(capture.getApprovals(id, 'cursor'), []);
			await capture.connect(id, readable, async () => true);
			assert.deepEqual(notices.slice(-2), ['initializing', 'ready']);
			await capture.connect(id, unreadable, async () => true);
			assert.deepEqual(notices.slice(-2), ['initializing', 'selection_unavailable']);
			assert.deepEqual(capture.getApprovals(id, 'cursor'), [{ sourceSessionId: readable.identity.sourceSessionId, workspaceId }]);
		} finally { capture.dispose(); recording.dispose(); }
	});

	test('Cursor ties prompts and real completed replies to the exact approved chat and stops on withdrawal', async () => {
		const path = join(temporary, 'state.vscdb');
		const db = new DatabaseSync(path);
		db.exec(`CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER,
			lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, value TEXT);
			CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);`);
		const selected = randomUUID();
		const other = randomUUID();
		const insert = db.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?, ?, ?)');
		insert.run(selected, 'ide-workspace', start - 100, start, 0, 0, 'unparsed private header');
		insert.run(other, 'ide-workspace', start - 200, start - 1, 0, 0, 'another private header');
		insert.run(randomUUID(), 'unrelated-workspace', start - 10, start, 0, 0, '');
		insert.run(randomUUID(), 'ide-workspace', start - 10, start, 0, 1, '');
		const save = db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)');
		const headers = new Map<string, object>();
		const bubble = (chat: string, type: number, timestamp: number, data: object,
			grouping: { visibleReply?: boolean; turnDurationMs?: number } = {}, id = randomUUID()) => {
			const createdAt = new Date(timestamp).toISOString();
			save.run(`bubbleId:${chat}:${id}`, JSON.stringify({ bubbleId: id, type, createdAt, ...data }));
			if (chat === selected) {
				headers.set(id, { bubbleId: id, type, createdAt, grouping: { isRenderable: true,
					isKeptFinalAiVisibleOutsideWorkedForGroup: grouping.visibleReply, turnDurationMs: grouping.turnDurationMs } });
			}
			return id;
		};
		const storeState = (status: string, generatingBubbleIds: string[] = [], chunked = false) => {
			const items = [...headers.values()];
			const chunkSize = 2;
			const chunkCount = Math.ceil(items.length / chunkSize);
			const headerLog = chunked ? { count: items.length, chunkCount, chunkSize } : undefined;
			if (chunked) {
				for (let index = 0; index < chunkCount; index++) {
					save.run(`composerConvHeaders:${selected}:${String(index).padStart(6, '0')}`,
						JSON.stringify(items.slice(index * chunkSize, (index + 1) * chunkSize)));
				}
			}
			save.run('composerData:' + selected, JSON.stringify({ status, generatingBubbleIds, headerLog, fullConversationHeadersOnly: chunked ? [] : items }));
		};
		save.run('composerData:' + other, 'this content must never be parsed');
		bubble(selected, 1, start - 10, { text: 'past prompt' });
		bubble(selected, 2, start - 3, { text: 'past answer' }, { visibleReply: true });
		storeState('completed');

		const chats = await cursorChats(path, 'ide-workspace', workspaceId);
		assert.deepEqual(chats.map(chat => chat.identity.sourceSessionId), [selected, other]);
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		await recording.start();
		const id = recording.sessionId!;
		const events: TrackerEvent[] = [];
		const notices: string[] = [];
		let allowed = true;
		let now = start;
		let reads = 0;
		const capture = new NativeIdeChatCapture(recording, { write: async event => {
			assert.equal(validateEvent(event).valid, true);
			events.push(event);
		}, flush: async () => {} }, {
			permits: () => allowed, enrollNative: async (identity, confirm, provider) => {
				assert.equal(provider, 'cursor');
				assert.deepEqual(identity, chats[0].identity);
				return await confirm('Synthetic approval') ? new Date(start).toISOString() : undefined;
			}
		}, (_, state) => notices.push(state), () => now);
		const chat = { ...chats[0], read: async (since: number) => { reads++; return chats[0].read(since); } };
		try {
			await capture.connect(id, chat, async () => false);
			await capture.poll();
			assert.equal(reads, 0);
			assert.deepEqual(capture.getApprovals(id, 'cursor'), []);
			await capture.connect(id, chat, async () => true);
			assert.equal(reads, 1);
			assert.deepEqual(capture.getApprovals(id, 'cursor'), [{ sourceSessionId: selected, workspaceId }]);
			assert.deepEqual(notices, ['initializing', 'declined', 'initializing', 'ready']);
			assert.equal(events.length, 0);

			now = start + 20;
			bubble(selected, 1, start + 1, { text: 'new prompt' });
			bubble(other, 1, start + 2, { text: 'private unrelated prompt' });
			bubble(selected, 2, start + 3, { textDescription: 'generated summary', completedAtMs: start + 5 });
			bubble(selected, 2, start + 4, { text: 'internal progress text' });
			const stream = bubble(selected, 2, start + 5, { text: 'still streaming' }, { visibleReply: true }, `${randomUUID()}/s:1`);
			storeState('generating', [stream], true);
			await capture.poll();
			assert.deepEqual(events.map(event => event.eventType), ['ai.prompt.submitted']);

			now = start + 40;
			bubble(selected, 2, start + 5, { text: 'final answer', allThinkingBlocks: ['private reasoning'] }, { visibleReply: true }, stream);
			storeState('completed', [], true);
			await capture.poll();
			await capture.poll();
			assert.deepEqual(events.map(event => [event.sourceSessionId, event.eventType, 'text' in event.payload ? event.payload.text : null]),
				[[selected, 'ai.prompt.submitted', 'new prompt'], [selected, 'ai.response.completed', 'final answer']]);

			bubble(selected, 1, start + 41, { text: 'next prompt' });
			bubble(selected, 2, start + 42, { text: 'interrupted reply' }, { visibleReply: true });
			now = start + 45;
			storeState('aborted');
			await capture.poll();
			assert.equal(events.filter(event => event.eventType === 'ai.response.completed').length, 1);

			const quick = bubble(selected, 1, start + 46, { text: 'quick prompt' });
			bubble(selected, 2, start + 47, { text: 'quick final answer' }, { visibleReply: true, turnDurationMs: 1 });
			bubble(selected, 1, start + 50, { text: 'another prompt' });
			const unfinished = bubble(selected, 2, start + 51, { text: 'unfinished answer' }, { visibleReply: true });
			now = start + 55;
			storeState('generating', [unfinished]);
			await capture.poll();
			assert.deepEqual(events.flatMap(event => event.eventType === 'ai.response.completed' && 'text' in event.payload
				? [[event.payload.messageId, event.payload.text]] : []).slice(1), [[quick, 'quick final answer']]);

			const previousLength = headers.size;
			headers.delete(headers.keys().next().value!);
			bubble(selected, 1, start + 56, { text: 'prompt after a same-size rotation' });
			now = start + 57;
			storeState('generating');
			assert.equal(headers.size, previousLength);
			await capture.poll();
			await capture.poll();
			assert.equal(events.filter(event => event.eventType === 'ai.prompt.submitted'
				&& 'text' in event.payload && event.payload.text === 'prompt after a same-size rotation').length, 1);

			allowed = false;
			const readsBeforeWithdrawal = reads;
			await capture.poll();
			assert.equal(reads, readsBeforeWithdrawal);
			assert.equal(notices.at(-1), 'interrupted');
			assert.deepEqual(capture.getApprovals(id, 'cursor'), []);
		} finally {
			capture.dispose();
			recording.dispose();
			db.close();
		}
	});

	test('Copilot verifies the selected log and captures only new visible completed turns', async () => {
		const directory = join(temporary, 'chatSessions');
		await mkdir(directory);
		const selected = randomUUID();
		const other = randomUUID();
		const path = join(directory, selected + '.jsonl');
		const snapshot = { kind: 0, v: { version: 3, sessionId: selected, creationDate: start - 10, requests: [
			{ requestId: 'past', timestamp: start, message: { text: 'previous question' }, response: ['previous answer'], modelState: { value: 1 } }
		] } };
		await writeFile(path, line(snapshot));
		await writeFile(join(directory, other + '.jsonl'), 'invalid content in an unselected chat\n');
		const chats = await copilotChats(directory, workspaceId);
		assert.equal(chats.length, 2);
		const chat = chats.find(candidate => candidate.identity.sourceSessionId === selected)!;
		assert.deepEqual(await chat.read(start), []);
		await appendFile(path, line({ kind: 2, k: ['requests'], v: [
			{ requestId: 'new', timestamp: start + 1, message: { text: 'new question' }, modelState: { value: 0 }, response: [
				{ value: 'visible ' }, { kind: 'thinking', value: 'private reasoning' }, { kind: 'toolInvocationSerialized', value: 'tool output' }
			] },
			{ requestId: 'cancelled', timestamp: start + 3, response: [{ value: 'cancelled text' }], modelState: { value: 2 } },
			{ requestId: 'hidden', timestamp: start + 3, message: 'hidden question', hiddenFromTranscript: true }
		] }));
		assert.deepEqual(await chat.read(start), [{ id: 'new', role: 'prompt', text: 'new question', timestampMs: start + 1 }]);
		await appendFile(path, line({ kind: 2, k: ['requests', 1, 'response'], v: [{ value: 'answer' }] })
			+ line({ kind: 1, k: ['requests', 1, 'modelState'], v: { value: 1 } })
			+ '{"kind":1,');
		assert.deepEqual(await chat.read(start), [{ id: 'new', role: 'prompt', text: 'new question', timestampMs: start + 1 },
			{ id: 'new', role: 'response', text: 'visible answer', timestampMs: start + 1 }]);
		await writeFile(path, line({ ...snapshot, v: { ...snapshot.v, sessionId: other } }));
		await assert.rejects(chat.read(start), /cannot be verified/);
	});
});
