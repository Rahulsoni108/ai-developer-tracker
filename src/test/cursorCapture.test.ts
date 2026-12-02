import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventPersistence } from '../eventPersistence';
import { CursorCapture, type CursorCaptureState } from '../cursorCapture';
import { RecordingController } from '../recording';
import type { ActivityWriter } from '../jsonlWriter';
import type { TrackerEvent } from '../eventSchema';

suite('Cursor Capture Controller', () => {
	let testDir: string;
	let workspaceDir: string;
	let workspaceId: string;
	let cursorUserDir: string;
	let stateDbPath: string;

	class MockWriter implements ActivityWriter {
		readonly written: TrackerEvent[] = [];
		async write(event: TrackerEvent): Promise<void> {
			this.written.push(event);
		}
		async flush(): Promise<void> {}
	}

	setup(async () => {
		testDir = join(tmpdir(), `cursor-capture-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		workspaceDir = join(testDir, 'my-candidate-project');
		workspaceId = createHash('sha256').update(pathToFileURL(workspaceDir).href).digest('hex');
		cursorUserDir = join(testDir, 'Cursor', 'User');

		const workspaceStorage = join(cursorUserDir, 'workspaceStorage', 'hash-test-ws');
		await mkdir(workspaceDir, { recursive: true });
		await mkdir(workspaceStorage, { recursive: true });

		await writeFile(
			join(workspaceStorage, 'workspace.json'),
			JSON.stringify({ folder: `file://${workspaceDir}` })
		);

		stateDbPath = join(workspaceStorage, 'state.vscdb');
		const db = new DatabaseSync(stateDbPath);
		db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
		db.close();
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

	test('transitions to unavailable when appName is not Cursor', async () => {
		const recording = createRecording();
		const writer = new MockWriter();
		const states: CursorCaptureState[] = [];

		const capture = new CursorCapture(recording, writer, {
			workspacePath: workspaceDir,
			approvedWorkspaceId: () => workspaceId,
			appName: 'Visual Studio Code',
			onStateChange: s => states.push(s)
		});

		await recording.start();
		assert.equal(capture.getState(), 'unavailable');
		capture.dispose();
	});

	test('activates, starts polling, and processes events in Cursor environment', async () => {
		const recording = createRecording();
		const writer = new MockWriter();
		const states: CursorCaptureState[] = [];

		const capture = new CursorCapture(recording, writer, {
			workspacePath: workspaceDir,
			approvedWorkspaceId: () => workspaceId,
			appName: 'Cursor',
			cursorUserDir,
			pollIntervalMs: 25,
			onStateChange: s => states.push(s)
		});

		assert.equal(capture.getState(), 'not_started');

		// Start recording
		await recording.start();
		await capture.waitForReady();
		assert.equal(capture.getState(), 'ready');
		assert.ok(capture.getReader());
		assert.ok(capture.getParser());

		const db = new DatabaseSync(stateDbPath);
		const update = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
		update.run('aiService.prompts', JSON.stringify([{ text: 'Add an endpoint' }]));
		update.run(
			'aiService.generations',
			JSON.stringify([
				{
					unixMs: Date.now() + 50,
					generationUUID: randomUUID(),
					type: 'composer',
					textDescription: 'Add user authentication endpoint'
				}
			])
		);
		db.close();

		// Wait for poller to read and parser to write
		await new Promise(r => setTimeout(r, 100));

		assert.equal(writer.written.length, 1);
		assert.equal(writer.written[0].eventType, 'ai.prompt.submitted');
		assert.equal(writer.written[0].source, 'cursor');
		assert.equal(writer.written[0].sourceSessionId, 'hash-test-ws');

		// The production writer receives fixture-only source approval to isolate workspace identity.
		const approvedEvents: unknown[] = [];
		const persistence = new EventPersistence({ enqueue: async event => { approvedEvents.push(event); }, close: async () => {} },
			{ write: async () => {}, flush: async () => {} }, undefined, { context: () => ({
				recordingActive: recording.isRecording, sessionId: recording.sessionId!, approvedWorkspaceIds: [workspaceId],
				confirmedCodexSessions: [], codexContentConsent: false,
				confirmedCursorSessions: [{ sourceSessionId: 'hash-test-ws', workspaceId }], cursorContentConsent: true
			}) });
		try {
			assert.equal(capture.getDiscovery()?.workspaceId, 'hash-test-ws');
			for (const event of writer.written) {
				assert.equal(event.workspaceId, workspaceId);
				await persistence.write(event);
			}
			await assert.rejects(persistence.write({ ...writer.written[0], eventId: randomUUID(), workspaceId: 'hash-test-ws' }));
			assert.deepEqual(approvedEvents, writer.written);
		} finally { await persistence.close(); }

		// Stop recording
		await recording.stop();
		assert.equal(capture.getState(), 'stopped');
		assert.equal(capture.getReader(), undefined);
		assert.equal(capture.getParser(), undefined);

		capture.dispose();
	});

	test('skips discovery when the workspace has no recording approval', async () => {
		const recording = createRecording();
		const capture = new CursorCapture(recording, new MockWriter(), {
			workspacePath: workspaceDir,
			approvedWorkspaceId: () => undefined,
			cursorUserDir,
			appName: 'Cursor'
		});
		try {
			await recording.start();
			assert.equal(await capture.waitForReady(), false);
			assert.equal(capture.getState(), 'unavailable');
			assert.equal(capture.getDiscovery(), undefined);
		} finally { capture.dispose(); recording.dispose(); }
	});

	test('does not report ready for a SQLite database without the required schema', async () => {
		const db = new DatabaseSync(stateDbPath);
		db.exec('DROP TABLE ItemTable');
		db.close();
		const recording = createRecording();
		const states: CursorCaptureState[] = [];
		const diagnostics: string[] = [];
		const capture = new CursorCapture(recording, new MockWriter(), {
			workspacePath: workspaceDir, approvedWorkspaceId: () => workspaceId, appName: 'Cursor', cursorUserDir,
			onStateChange: state => states.push(state), onDiagnostic: diagnostic => diagnostics.push(diagnostic)
		});
		try {
			await recording.start();
			assert.equal(await capture.waitForReady(), false);
			assert.deepEqual(states, ['initializing', 'interrupted']);
			assert.ok(diagnostics.includes('db_error'));
			assert.ok(!diagnostics.includes('poll_completed'));
		} finally { capture.dispose(); recording.dispose(); }
	});

	test('stopping during the initial read leaves the Cursor reader stopped', async () => {
		const recording = createRecording();
		const states: CursorCaptureState[] = [];
		const capture = new CursorCapture(recording, new MockWriter(), {
			workspacePath: workspaceDir, approvedWorkspaceId: () => workspaceId, appName: 'Cursor', cursorUserDir,
			onStateChange: state => states.push(state),
			onDiagnostic: diagnostic => { if (diagnostic === 'poll_started') { recording.stop(); } }
		});
		try {
			await recording.start();
			assert.equal(await capture.waitForReady(), false);
			assert.deepEqual(states, ['initializing', 'stopped']);
			assert.equal(capture.getReader(), undefined);
			assert.equal(capture.getDiscovery(), undefined);
		} finally { capture.dispose(); recording.dispose(); }
	});

	test('transitions to interrupted if state.vscdb is missing', async () => {
		const emptyProjectDir = join(testDir, 'empty-project');
		await mkdir(emptyProjectDir, { recursive: true });

		const recording = createRecording();
		const writer = new MockWriter();

		const capture = new CursorCapture(recording, writer, {
			workspacePath: emptyProjectDir,
			approvedWorkspaceId: () => workspaceId,
			appName: 'Cursor',
			cursorUserDir
		});

		await recording.start();
		await capture.waitForReady();
		assert.equal(capture.getState(), 'interrupted');
		capture.dispose();
	});
});
