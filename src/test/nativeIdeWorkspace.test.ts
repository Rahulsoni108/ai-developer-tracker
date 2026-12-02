import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { discoverCopilotWorkspace } from '../copilotDiscovery';
import type { TrackerEvent } from '../eventSchema';
import { NativeIdeChatCapture } from '../nativeIdeChatCapture';
import { copilotChats, cursorChats } from '../nativeIdeChatSources';
import { resolveNativeIdeWorkspace, verifyNativeIdeStorage } from '../nativeIdeWorkspace';
import { RecordingController } from '../recording';

const localUri = (fsPath: string) => ({ scheme: 'file', authority: '', fsPath, toString: () => pathToFileURL(fsPath).href });
const editorWorkspaceId = 'b'.repeat(32);

suite('Native IDE workspace scope', () => {
	let directory: string;
	let store: string;
	let configuration: ReturnType<typeof localUri>;
	let storage: ReturnType<typeof localUri>;
	let first: { name: string; uri: ReturnType<typeof localUri> };
	let second: typeof first;

	setup(async () => {
		directory = await mkdtemp(join(await realpath(tmpdir()), 'tracker-ide-workspace-'));
		configuration = localUri(join(directory, 'Assessment.code-workspace'));
		first = { name: 'first', uri: localUri(join(directory, 'first')) };
		second = { name: 'second', uri: localUri(join(directory, 'second')) };
		store = join(directory, 'workspaceStorage', editorWorkspaceId);
		storage = localUri(join(store, 'superdriven.ai-developer-tracker'));
		await Promise.all([mkdir(first.uri.fsPath), mkdir(second.uri.fsPath), mkdir(store, { recursive: true })]);
		await writeFile(configuration.fsPath, JSON.stringify({ folders: [{ path: 'first' }, { path: 'second' }] }));
		await writeFile(join(store, 'workspace.json'), JSON.stringify({ workspace: configuration.toString() }));
	});

	teardown(async () => { await rm(directory, { recursive: true, force: true }); });

	test('keeps the approved roots for a recording and detects a folder, workspace file or store change', () => {
		const editorFolders = [first, second];
		const snapshot = resolveNativeIdeWorkspace(storage, configuration, editorFolders)!;
		assert.deepEqual(snapshot.folders, [first, second]);
		assert.equal(snapshot.key, resolveNativeIdeWorkspace(storage, configuration, [second, first])?.key);
		editorFolders.splice(0, 1);
		assert.deepEqual(snapshot.folders, [first, second]);
		assert.notEqual(snapshot.key, resolveNativeIdeWorkspace(storage, configuration, editorFolders)?.key);
		assert.notEqual(snapshot.key, resolveNativeIdeWorkspace(storage, localUri(join(directory, 'Different.code-workspace')), [first, second])?.key);
		assert.notEqual(snapshot.key, resolveNativeIdeWorkspace(localUri(join(directory, 'workspaceStorage', 'c'.repeat(32), 'extension')),
			configuration, [first, second])?.key);
		assert.equal(resolveNativeIdeWorkspace(storage, undefined, [second])?.target.kind, 'folder');
		assert.equal(resolveNativeIdeWorkspace(storage, { ...configuration, scheme: 'untitled' }, [first, second]), undefined);
	});

	test('Copilot resolves the saved workspace store and binds the exact chat to the chosen second root', async () => {
		const scope = resolveNativeIdeWorkspace(storage, configuration, [first, second])!;
		const savedChat = randomUUID();
		await mkdir(join(store, 'chatSessions'));
		const chatPath = join(store, 'chatSessions', savedChat + '.jsonl');
		let now = Date.now();
		await writeFile(chatPath, JSON.stringify({ kind: 0, v: {
			version: 3, sessionId: savedChat, creationDate: now - 10, requests: []
		} }) + '\n');
		const result = await discoverCopilotWorkspace(scope.target, { appName: 'Visual Studio Code', workspaceStorageDir: scope.store });
		if (result.status !== 'ready') { assert.fail('The saved workspace store should be ready'); }

		const secondId = createHash('sha256').update(scope.folders[1].uri.toString()).digest('hex');
		const [chat] = await copilotChats(result.chatSessionsDir, secondId);
		assert.equal(chat.identity.sourceSessionId, savedChat);
		assert.equal(chat.identity.workspaceId, secondId);
		const recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, async () => true);
		const written: TrackerEvent[] = [];
		const capture = new NativeIdeChatCapture(recording, { write: async event => { written.push(event); }, flush: async () => {} }, {
			permits: () => true,
			enrollNative: async (identity, confirm) => {
				assert.equal(identity.workspaceId, secondId);
				return await confirm('Approve exact second-root chat') ? new Date(now).toISOString() : undefined;
			}
		}, () => {}, () => now);
		try {
			await recording.start();
			await capture.connect(recording.sessionId!, chat, async () => true);
			now += 100;
			await appendFile(chatPath, JSON.stringify({ kind: 2, k: ['requests'], v: [{ requestId: 'second-root-request',
				timestamp: now, message: { text: 'Synthetic second-root prompt' } }] }) + '\n');
			await capture.poll();
			assert.deepEqual(written.map(event => [event.workspaceId, event.sourceSessionId]), [[secondId, savedChat]]);
			recording.stop();
			await recording.start();
			assert.deepEqual(capture.getApprovals(recording.sessionId!, 'copilot'), []);
		} finally { capture.dispose(); recording.dispose(); }

		assert.equal(await verifyNativeIdeStorage(scope.store, { kind: 'folder', path: second.uri.fsPath }), 'workspace_unverified');
		await writeFile(join(store, 'workspace.json'), JSON.stringify({ folder: second.uri.toString() }));
		assert.deepEqual(await discoverCopilotWorkspace(scope.target, { appName: 'Visual Studio Code', workspaceStorageDir: scope.store }),
			{ status: 'workspace_unverified' });
	});

	test('Cursor uses the active workspace ID to find chats and the chosen root for consent scope', async () => {
		const scope = resolveNativeIdeWorkspace(storage, configuration, [first, second])!;
		assert.equal(await verifyNativeIdeStorage(scope.store, scope.target), 'ready');
		const dbPath = join(directory, 'state.vscdb');
		const db = new DatabaseSync(dbPath);
		const selected = randomUUID();
		try {
			db.exec('CREATE TABLE composerHeaders (composerId TEXT, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER)');
			const insert = db.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, 0, 0)');
			insert.run(selected, editorWorkspaceId, Date.now(), Date.now());
			insert.run(randomUUID(), 'different-window-id', Date.now(), Date.now());
		} finally { db.close(); }

		const secondId = createHash('sha256').update(scope.folders[1].uri.toString()).digest('hex');
		const chats = await cursorChats(dbPath, editorWorkspaceId, secondId);
		assert.deepEqual(chats.map(chat => ({ id: chat.identity.sourceSessionId, workspace: chat.identity.workspaceId })),
			[{ id: selected, workspace: secondId }]);
	});
});
