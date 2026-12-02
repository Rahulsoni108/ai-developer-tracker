import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverCopilotWorkspace, isCopilotHost } from '../copilotDiscovery';
import { IDE_RETRY_LIMIT, retryIdeDiscovery } from '../ideCaptureRetry';
import { copilotChats } from '../nativeIdeChatSources';

suite('Copilot Chat Discovery', () => {
	const appName = 'Visual Studio Code';
	const workspaceId = '1'.repeat(32);
	let testDir: string;
	let project: string;

	setup(async () => {
		testDir = await mkdtemp(join(await realpath(tmpdir()), 'copilot-discovery-'));
		project = join(testDir, 'Assessment Workspace');
		await mkdir(project);
	});

	teardown(async () => { await rm(testDir, { recursive: true, force: true }); });

	const storePath = (userData: string) => join(testDir, userData, 'User', 'workspaceStorage', workspaceId);

	async function createStore(userData: string, folder = project, withChats = true) {
		const store = storePath(userData);
		await mkdir(store, { recursive: true });
		await writeFile(join(store, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(folder).href }));
		if (withChats) { await mkdir(join(store, 'chatSessions')); }
		return store;
	}

	test('only supports desktop VS Code product names, including Insiders', async () => {
		const store = await createStore('active');
		assert.equal(isCopilotHost(appName), true);
		assert.equal((await discoverCopilotWorkspace(project, { appName: 'Visual Studio Code - Insiders', workspaceStorageDir: store })).status, 'ready');
		for (const unsupported of ['Cursor', 'Cursor - Insiders', 'VSCodium', 'Code - OSS']) {
			assert.equal(isCopilotHost(unsupported), false);
			assert.deepEqual(await discoverCopilotWorkspace(project, { appName: unsupported, workspaceStorageDir: store }), { status: 'not_vscode' });
		}
	});

	test('only lists chats from the store supplied by the current window when another instance has the same folder', async () => {
		const other = await createStore('default-user-data');
		const active = await createStore('custom-user-data');
		const session = randomUUID();
		await writeFile(join(other, 'chatSessions', randomUUID() + '.jsonl'), 'synthetic log\n');
		await writeFile(join(active, 'chatSessions', session + '.jsonl'), 'synthetic log\n');

		const result = await discoverCopilotWorkspace(project, { appName, workspaceStorageDir: active });
		if (result.status !== 'ready') { assert.fail('The active workspace store should be ready'); }
		assert.equal(result.workspaceId, workspaceId);
		assert.equal(result.chatSessionsDir, join(active, 'chatSessions'));
		assert.deepEqual((await copilotChats(result.chatSessionsDir, 'a'.repeat(64))).map(chat => chat.identity.sourceSessionId), [session]);
	});

	test('does not fall back to another matching store when the window context is missing or its store has no sessions', async () => {
		await createStore('other-user-data');
		const active = await createStore('active-user-data', project, false);
		assert.deepEqual(await discoverCopilotWorkspace(project, { appName }), { status: 'storage_unavailable' });
		assert.deepEqual(await discoverCopilotWorkspace(project, { appName, workspaceStorageDir: active }), { status: 'chat_sessions_missing', workspaceId });
	});

	test('rechecks the same store as Copilot saves its first chat', async () => {
		const active = await createStore('active-user-data', project, false);
		const sessionId = randomUUID();
		const result = await retryIdeDiscovery(async () => {
			const store = await discoverCopilotWorkspace(project, { appName, workspaceStorageDir: active });
			if (store.status === 'chat_sessions_missing') {
				await mkdir(join(active, 'chatSessions'));
				await writeFile(join(active, 'chatSessions', sessionId + '.jsonl'), 'synthetic log\n');
				return [];
			}
			return store.status === 'ready' ? await copilotChats(store.chatSessionsDir, 'a'.repeat(64)) : undefined;
		}, chats => chats?.length === 0, () => true, 0);
		assert.deepEqual(result?.map(chat => chat.identity.sourceSessionId), [sessionId]);
	});

	test('empty discovery retries are bounded and stop as soon as the recording is no longer current', async () => {
		let scans = 0;
		const read = async () => { scans++; return []; };
		assert.deepEqual(await retryIdeDiscovery(read, () => true, () => true, 0), []);
		assert.equal(scans, IDE_RETRY_LIMIT + 1);
		scans = 0;
		assert.equal(await retryIdeDiscovery(read, () => true, () => scans === 0, 0), undefined);
		assert.equal(scans, 1);
	});

	test('rejects a current store whose metadata belongs to a different workspace', async () => {
		await createStore('other-user-data');
		const anotherFolder = join(testDir, 'different-folder');
		await mkdir(anotherFolder);
		const active = await createStore('active-user-data', anotherFolder);
		assert.deepEqual(await discoverCopilotWorkspace(project, { appName, workspaceStorageDir: active }), { status: 'workspace_unverified' });
	});

	test('requires readable local folder metadata in the active store', async () => {
		const active = storePath('active');
		await mkdir(active, { recursive: true });
		const options = { appName, workspaceStorageDir: active };
		assert.deepEqual(await discoverCopilotWorkspace(project, options), { status: 'workspace_unverified' });
		for (const metadata of ['not-json', '{"folder":"vscode-remote://ssh-remote+example/folder"}', '{"workspace":"file:///other.code-workspace"}']) {
			await writeFile(join(active, 'workspace.json'), metadata);
			assert.deepEqual(await discoverCopilotWorkspace(project, options), { status: 'workspace_unverified' });
		}
	});

	test('rejects a chat directory that redirects to a different store', async () => {
		const other = await createStore('other-user-data');
		const active = await createStore('active-user-data', project, false);
		await symlink(join(other, 'chatSessions'), join(active, 'chatSessions'), 'junction');
		assert.deepEqual(await discoverCopilotWorkspace(project, { appName, workspaceStorageDir: active }), { status: 'storage_unavailable' });
	});
});
