import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventPersistence } from '../eventPersistence';
import { CopilotCapture, type CopilotCaptureState } from '../copilotCapture';
import { RecordingController } from '../recording';
import type { ActivityWriter } from '../jsonlWriter';
import type { TrackerEvent, CodexMessagePayload } from '../eventSchema';

suite('Copilot Capture Controller', () => {
	let testDir: string;
	let workspaceDir: string;
	let workspaceId: string;
	const appName = 'Visual Studio Code';
	const storageId = 'c'.repeat(32);
	let workspaceStorageDir: string;
	let chatSessionsDir: string;

	class MockWriter implements ActivityWriter {
		readonly written: TrackerEvent[] = [];
		async write(event: TrackerEvent): Promise<void> {
			this.written.push(event);
		}
		async flush(): Promise<void> {}
	}

	setup(async () => {
		testDir = join(await realpath(tmpdir()), `copilot-capture-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		workspaceDir = join(testDir, 'candidate-copilot-project');
		workspaceId = createHash('sha256').update(pathToFileURL(workspaceDir).href).digest('hex');
		workspaceStorageDir = join(testDir, 'Code', 'User', 'workspaceStorage', storageId);
		chatSessionsDir = join(workspaceStorageDir, 'chatSessions');

		await mkdir(workspaceDir, { recursive: true });
		await mkdir(chatSessionsDir, { recursive: true });

		await writeFile(
			join(workspaceStorageDir, 'workspace.json'),
			JSON.stringify({ folder: pathToFileURL(workspaceDir).href })
		);
	});

	teardown(async () => {
		try {
			await rm(testDir, { recursive: true, force: true });
		} catch {
			// ignore cleanup
		}
	});

	const createRecording = () =>
		new RecordingController({ text: '', command: '', tooltip: '', show() {}, dispose() {} }, async () => true);

	test('transitions to unavailable when the window does not provide a workspace store', async () => {
		const recording = createRecording();
		const writer = new MockWriter();
		const states: CopilotCaptureState[] = [];

		const capture = new CopilotCapture(recording, writer, {
			workspacePath: workspaceDir,
			approvedWorkspaceId: () => workspaceId,
			appName,
			onStateChange: s => states.push(s)
		});

		await recording.start();
		await capture.waitForReady();
		assert.equal(capture.getState(), 'unavailable');
		capture.dispose();
	});

	test('activates, starts polling, and processes chat turns into events during active recording', async () => {
		const recording = createRecording();
		const writer = new MockWriter();
		const states: CopilotCaptureState[] = [];
		const startup: string[] = [];

		const capture = new CopilotCapture(recording, writer, {
			workspacePath: workspaceDir,
			approvedWorkspaceId: () => workspaceId,
			appName, workspaceStorageDir,
			pollIntervalMs: 25,
			onStateChange: s => { states.push(s); startup.push(s); },
			onDiagnostic: diagnostic => startup.push(diagnostic)
		});

		assert.equal(capture.getState(), 'not_started');

		// Start recording
		await recording.start();
		await capture.waitForReady();
		assert.equal(capture.getState(), 'ready');
		assert.deepEqual(startup.slice(0, 4), ['initializing', 'poll_started', 'poll_completed', 'ready']);
		assert.ok(capture.getReader());
		assert.ok(capture.getParser());

		// Write a new session file into chatSessions
		const sessionFile = join(chatSessionsDir, 'live-session.jsonl');
		const line = JSON.stringify({
			kind: 0,
			v: {
				sessionId: 'live-session',
				requests: [
					{
						requestId: 'req-live-1',
						timestamp: Date.now() + 10,
						message: { text: 'How do I optimize SQL queries?' },
						response: [{ value: 'Add appropriate composite indexes.' }],
						responseId: 'resp-live-1',
						modelState: { value: 1, completedAt: Date.now() + 20 }
					}
				]
			}
		});

		await writeFile(sessionFile, line + '\n');

		// Wait for poller pass
		await new Promise(r => setTimeout(r, 80));

		// Verify events were parsed and written to writer
		assert.ok(writer.written.length >= 2, `Expected at least 2 events, got ${writer.written.length}`);
		const promptEvent = writer.written.find(e => e.eventType === 'ai.prompt.submitted');
		const responseEvent = writer.written.find(e => e.eventType === 'ai.response.completed');

		assert.ok(promptEvent);
		assert.equal(promptEvent?.source, 'copilot');
		assert.equal((promptEvent?.payload as CodexMessagePayload).text, 'How do I optimize SQL queries?');

		assert.ok(responseEvent);
		assert.equal(responseEvent?.source, 'copilot');
		assert.equal((responseEvent?.payload as CodexMessagePayload).text, 'Add appropriate composite indexes.');

		// The production writer receives fixture-only source approval to isolate workspace identity.
		const approvedEvents: unknown[] = [];
		const persistence = new EventPersistence({ enqueue: async event => { approvedEvents.push(event); }, close: async () => {} },
			{ write: async () => {}, flush: async () => {} }, undefined, { context: () => ({
				recordingActive: recording.isRecording, sessionId: recording.sessionId!, approvedWorkspaceIds: [workspaceId],
				confirmedCodexSessions: [], codexContentConsent: false,
				confirmedCopilotSessions: [{ sourceSessionId: 'live-session', workspaceId }], copilotContentConsent: true
			}) });
		try {
			const discovery = capture.getDiscovery();
			assert.equal(discovery?.status, 'ready');
			assert.equal(discovery.workspaceId, storageId);
			for (const event of writer.written) {
				assert.equal(event.workspaceId, workspaceId);
				await persistence.write(event);
			}
			await assert.rejects(persistence.write({ ...writer.written[0], eventId: randomUUID(), workspaceId: storageId }));
			assert.deepEqual(approvedEvents, writer.written);
		} finally { await persistence.close(); }

		// Stop recording
		await recording.stop();
		assert.equal(capture.getState(), 'stopped');

		capture.dispose();
	});

	test('skips discovery when the workspace has no recording approval', async () => {
		const recording = createRecording();
		const capture = new CopilotCapture(recording, new MockWriter(), {
			workspacePath: workspaceDir,
			approvedWorkspaceId: () => undefined,
			appName, workspaceStorageDir
		});
		try {
			await recording.start();
			assert.equal(await capture.waitForReady(), false);
			assert.equal(capture.getState(), 'unavailable');
			assert.equal(capture.getDiscovery(), undefined);
		} finally { capture.dispose(); recording.dispose(); }
	});

	test('does not report ready when the initial Copilot session file cannot be read', async () => {
		await mkdir(join(chatSessionsDir, 'broken.jsonl'));
		const recording = createRecording();
		const states: CopilotCaptureState[] = [];
		const diagnostics: string[] = [];
		const capture = new CopilotCapture(recording, new MockWriter(), {
			workspacePath: workspaceDir, approvedWorkspaceId: () => workspaceId, appName, workspaceStorageDir,
			onStateChange: state => states.push(state), onDiagnostic: diagnostic => diagnostics.push(diagnostic)
		});
		try {
			await recording.start();
			assert.equal(await capture.waitForReady(), false);
			assert.deepEqual(states, ['initializing', 'interrupted']);
			assert.ok(diagnostics.includes('file_read_error'));
		} finally { capture.dispose(); recording.dispose(); }
	});

	test('a cancelled preparation cannot stop the replacement Copilot reader', async () => {
		const recording = createRecording();
		let enter!: () => void; let release!: () => void;
		const entered = new Promise<void>(resolve => { enter = resolve; });
		const held = new Promise<void>(resolve => { release = resolve; });
		let prepares = 0;
		const blocker = recording.addLifecycleListener({
			prepare: async () => { if (++prepares === 1) { enter(); await held; } },
			started: () => {}, stopped: () => {}, cancelled: () => {}
		});
		const capture = new CopilotCapture(recording, new MockWriter(), {
			workspacePath: workspaceDir, approvedWorkspaceId: () => workspaceId, appName, workspaceStorageDir
		});
		try {
			const previous = recording.start();
			await entered;
			recording.stop();
			await recording.start();
			assert.equal(await capture.waitForReady(), true);
			release();
			await previous;
			assert.equal(await capture.waitForReady(), true);
			assert.ok(capture.getReader());
		} finally { release(); blocker.dispose(); capture.dispose(); recording.dispose(); }
	});

	test('transitions to interrupted if chatSessions directory is missing', async () => {
		const recording = createRecording();
		const writer = new MockWriter();
		const states: CopilotCaptureState[] = [];

		// Create workspaceStorage without chatSessions
		const altStorage = join(testDir, 'Code', 'User', 'workspaceStorage', 'd'.repeat(32));
		const altWorkspace = join(testDir, 'alt-project');
		await mkdir(altWorkspace, { recursive: true });
		await mkdir(altStorage, { recursive: true });
		await writeFile(join(altStorage, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(altWorkspace).href }));

		const capture = new CopilotCapture(recording, writer, {
			workspacePath: altWorkspace,
			approvedWorkspaceId: () => workspaceId,
			appName, workspaceStorageDir: altStorage, pollIntervalMs: 20,
			onStateChange: s => states.push(s)
		});

		await recording.start();
		await capture.waitForReady();
		assert.equal(capture.getState(), 'interrupted');

		capture.dispose();
	});

	test('an empty successful poll restores readiness after a temporary directory error', async () => {
		const recording = createRecording();
		const states: CopilotCaptureState[] = [];
		let onInterrupted!: () => void;
		let onRecovered!: () => void;
		const interrupted = new Promise<void>(resolve => { onInterrupted = resolve; });
		const recovered = new Promise<void>(resolve => { onRecovered = resolve; });
		const capture = new CopilotCapture(recording, new MockWriter(), {
			workspacePath: workspaceDir, approvedWorkspaceId: () => workspaceId, appName, workspaceStorageDir, pollIntervalMs: 50,
			onStateChange: state => {
				if (state === 'ready' && states.at(-1) === 'interrupted') { onRecovered(); }
				states.push(state);
				if (state === 'interrupted') { onInterrupted(); }
			}
		});
		try {
			await recording.start();
			assert.equal(await capture.waitForReady(), true);
			const moved = chatSessionsDir + '-moved';
			await rename(chatSessionsDir, moved);
			await interrupted;
			await rename(moved, chatSessionsDir);
			await recovered;
			assert.deepEqual(states, ['initializing', 'ready', 'interrupted', 'ready']);
		} finally { capture.dispose(); recording.dispose(); }
	});
});
