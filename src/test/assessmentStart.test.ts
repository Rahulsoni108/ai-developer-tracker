import { stopRecordingCommand } from '../recordingCommands';
import { createFileEvent } from '../eventSchema';
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RecordingController } from '../recording';
import { AssessmentController } from '../assessmentController';
import { AssessmentConnectionStore } from '../assessmentStorage';
import { MockAssessmentApiClient } from '../assessmentApiClient';
import { AsyncLocalEventQueue } from '../asyncLocalEventQueue';
import { LocalEventQueue } from '../localEventQueue';
import { EventPersistence } from '../eventPersistence';
import { FileTracker } from '../fileTracker';
import { DiffTracker } from '../diffTracker';
import { approveRecordingWorkspaces, assessmentStartRecovery, checkAssessmentWorkspace, describeAssessmentStart, formatAssessmentStartReview,
	type AssessmentStartDiagnostic, type AssessmentStartStep } from '../assessmentStartDiagnostics';
import { formatAssessmentStatus } from '../assessmentCommands';

suite('Assessment production recording preparation', function () {
	this.timeout(15000);
	let root: string; let folder: vscode.WorkspaceFolder; let folders: vscode.WorkspaceFolder[];
	let queue: AsyncLocalEventQueue; let writer: EventPersistence; let recording: RecordingController; let files: FileTracker; let diffs: DiffTracker;
	let assessment: AssessmentController; let api: MockAssessmentApiClient; let store: AssessmentConnectionStore;
	let recordingConsent: boolean; let uploadConsent: boolean; let uploadDialogs: number; let starts: number;
	let steps: AssessmentStartDiagnostic[]; let prerequisiteCodes: AssessmentStartStep[]; let sequence: string[];
	let values: Map<string, unknown>; let secrets: Map<string, string>;
	const report = (step: AssessmentStartStep) => { prerequisiteCodes.push(step); assessment.reportStartPrerequisite(step); };
	const workspaceId = () => createHash('sha256').update(folder.uri.toString()).digest('hex');
	const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
	const recordingRequest = async (current: () => boolean): Promise<boolean> => {
		sequence.push('recording_confirmation'); report('recording_consent');
		if (!recordingConsent || !current()) { report(current() ? 'recording_consent_declined' : 'request_cancelled'); return false; }
		try { return await approveRecordingWorkspaces(folders, files, current, () => folders, report); }
		catch { recording.stop(); return false; } // Same fail-closed behavior as the production error handler.
	};
	async function drain(id?: string): Promise<void> { await diffs.flush(); await files.flush(); await writer.flush(); await writer.completeSession(id); }
	setup(async () => {
		root = await mkdtemp(join(tmpdir(), 'assessment-start-')); await mkdir(join(root, 'workspace')); await writeFile(join(root, 'workspace', 'app.ts'), 'export const dummy = 1;\n');
		folder = { uri: vscode.Uri.file(join(root, 'workspace')), name: 'dummy-assessment', index: 0 }; folders = [folder];
		values = new Map(); secrets = new Map(); steps = []; prerequisiteCodes = []; sequence = []; recordingConsent = true; uploadConsent = true; uploadDialogs = 0; starts = 0;
		queue = await AsyncLocalEventQueue.open({ scheme: 'file', fsPath: join(root, 'queue') }, [{ uri: folder.uri }], {}, {
			get: async key => secrets.get(key), store: async (key, value) => { secrets.set(key, value); }
		});
		recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, recordingRequest, () => new Date(), report);
		writer = new EventPersistence(queue, { write: async () => {}, flush: async () => {} });
		writer.attachRecording(recording, () => ({ approvedWorkspaceIds: files.getApprovedFolders().map(item => createHash('sha256').update(item.uri.toString()).digest('hex')),
			confirmedCodexSessions: [], codexContentConsent: false }));
		const host = { onDidChangeTextDocument: vscode.workspace.onDidChangeTextDocument, onDidSaveTextDocument: vscode.workspace.onDidSaveTextDocument,
			getWorkspaceFolder: (uri: vscode.Uri) => folders.find(item => uri.fsPath === item.uri.fsPath || uri.fsPath.startsWith(item.uri.fsPath + '/')),
			fs: vscode.workspace.fs, textDocuments: vscode.workspace.textDocuments, createFileSystemWatcher: vscode.workspace.createFileSystemWatcher };
		files = new FileTracker(recording, writer, vscode.Uri.file(join(root, 'queue')), () => recording.stop(), host);
		diffs = new DiffTracker(recording, files, writer, () => recording.stop(), {}, host);
		api = new MockAssessmentApiClient(() => new Date('2030-01-01T10:00:00.000Z')); api.seedInvitation('FIRST-PAIR', '2'); api.seedInvitation('SECOND-PAIR', '3');
		const actual = api.startOrResume.bind(api); api.startOrResume = async (...args) => { sequence.push('rails_start'); starts++; assert.equal(recording.isRecording, false); return actual(...args); };
		store = new AssessmentConnectionStore({ get: <T>(key: string, fallback?: T) => (values.get(key) ?? fallback) as T,
			update: async (key, value) => { values.set(key, structuredClone(value)); } }, {
			get: async key => secrets.get(key), store: async (key, value) => { secrets.set(key, value); }
		}, queue);
		assessment = new AssessmentController(api, store, recording, {
			validateStartWorkspace: async () => {
				const storage = vscode.Uri.file(join(root, 'queue'));
				await checkAssessmentWorkspace(folders, selected => LocalEventQueue.assertStorageOutsideWorkspaces(storage, selected));
			},
			flushStopped: id => drain(id), getStatus: ids => queue.getSessionEvidenceStatus(ids), disableDevelopmentUploads: async () => {}
		},
			async () => { sequence.push('upload_confirmation'); uploadDialogs++; return uploadConsent; }, () => {}, 1000, undefined, undefined,
			value => steps.push(value));
		await assessment.initialize(); await assessment.pair('FIRST-PAIR');
	});
	teardown(async () => { await assessment.dispose(); const id = recording.sessionId; recording.stop(); await drain(id); files.dispose(); diffs.dispose(); recording.dispose(); await writer.close(); await rm(root, { recursive: true, force: true }); });

	test('empty, remote, missing and overlapping folders offer Open Assessment Folder before contacting Rails or asking for consent', async () => {
		const getStatus = api.getStatus.bind(api);
		let statusChecks = 0;
		api.getStatus = async (...args) => { statusChecks++; return getStatus(...args); };
		for (const [uri, step] of [
			[undefined, 'workspace_required'],
			[vscode.Uri.parse('vscode-remote://test/project'), 'workspace_required'],
			[vscode.Uri.file(join(root, 'missing')), 'workspace_unavailable'],
			[vscode.Uri.file(root), 'workspace_storage_overlap']
		] as const) {
			folders = uri ? [{ ...folder, uri }] : [];
			await assessment.start();
			const diagnostic = assessment.view.lastStart!;
			assert.equal(diagnostic.step, step);
			assert.equal(assessmentStartRecovery(diagnostic).action, 'Open Assessment Folder');
			assert.equal(assessment.view.deadline, undefined);
		}
		assert.equal(statusChecks, 0);
		assert.equal(starts, 0);
		assert.deepEqual(sequence, []);
		folders = [folder];
		await assessment.start();
		assert.equal(assessment.view.state, 'active');
		assert.equal(starts, 1);
	});

	test('multi-root start skips consent and authorization until only the chosen folder is open', async () => {
		const unrelated = { uri: vscode.Uri.file(join(root, 'unrelated')), name: 'unrelated', index: 1 };
		const unrelatedFile = vscode.Uri.joinPath(unrelated.uri, 'note.ts');
		await mkdir(unrelated.uri.fsPath);
		await writeFile(unrelatedFile.fsPath, 'export const unrelated = true;\n');
		folders = [folder, unrelated];

		await assessment.start();
		const diagnostic = assessment.view.lastStart!;
		assert.equal(diagnostic.step, 'workspace_selection_required');
		assert.equal(assessmentStartRecovery(diagnostic).action, 'Open Assessment Folder');
		assert.equal(recording.isRecording, false);
		assert.deepEqual(sequence, []);
		assert.deepEqual(files.getApprovedFolders(), []);

		folders = [folder];
		await assessment.start();
		await diffs.flush(); await writer.flush();
		assert.equal(assessment.view.state, 'active');
		assert.deepEqual(files.getApprovedFolders(), [folder]);
		assert.equal(files.getFileContext(unrelatedFile), undefined);
		assert.deepEqual(files.getEligibleFiles().map(file => file.relativePath), ['app.ts']);
		const events = await queue.getPending(100);
		assert.ok(events.length > 0);
		assert.ok(events.every(event => event.workspaceId === workspaceId()));
	});

	test('review shows the verified connection, local folder, server timing and permission scope', () => {
		const notice = 'AI providers ready for setup: Codex. Review recording and uploads.';
		const first = formatAssessmentStartReview(folder, notice);
		assert.match(first, /Connection verified/);
		assert.match(first, /Only this folder is approved for recording/);
		assert.ok(first.includes(folder.uri.fsPath));
		assert.ok(first.includes(notice));
		assert.match(first, /timer starts after you agree and the server authorizes/);
		const original = '2030-01-01T11:00:00.000Z';
		assert.ok(formatAssessmentStartReview(folder, notice, original).includes(new Date(original).toLocaleString()));
	});

	test('recording confirmation proceeds through real workspace selection, storage and baselines to upload consent, Rails binding and active capture', async () => {
		await assessment.start(); await writer.flush(); assert.equal(assessment.view.state, 'active'); assert.equal(recording.isRecording, true);
		assert.deepEqual(sequence, ['recording_confirmation', 'upload_confirmation', 'rails_start']); assert.equal(starts, 1);
		assert.deepEqual(prerequisiteCodes, ['recording_consent', 'workspace_approval', 'workspace_approved', 'local_storage', 'diff_baseline', 'assessment_authorization']);
		assert.equal(assessment.view.lastStart?.status, 'active'); assert.equal(assessment.view.lastStart?.step, 'assessment_active');
		const status = (await store.load())!.serverStatus; assert.equal(status.localRecordingSessionIds[0], recording.sessionId); assert.ok(status.deadline);
	});
	test('workspace indexing must finish before a second dialog or Rails start, and reports its pending prerequisite', async () => {
		const entered = deferred(); const release = deferred(); const actual = files.selectWorkspaces.bind(files);
		files.selectWorkspaces = async selected => { entered.resolve(); await release.promise; await actual(selected); };
		const starting = assessment.start(); await entered.promise;
		assert.equal(uploadDialogs, 0); assert.equal(starts, 0); assert.equal(recording.isRecording, false); assert.equal(assessment.view.lastStart?.step, 'workspace_approval');
		await assessment.showStatus(); assert.equal(assessment.view.state, 'starting'); assert.equal(assessment.view.lastStart?.step, 'workspace_approval');
		release.resolve(); await starting; assert.equal(assessment.view.state, 'active'); assert.equal(starts, 1);
	});
	test('baseline preparation cannot start the timer early and reports progress before upload confirmation', async () => {
		const entered = deferred(); const release = deferred(); const actual = diffs.prepare.bind(diffs);
		diffs.prepare = async (...args) => { entered.resolve(); await release.promise; await actual(...args); };
		const starting = assessment.start(); await entered.promise;
		assert.equal(uploadDialogs, 0); assert.equal(starts, 0); assert.equal(recording.isRecording, false); assert.equal(assessment.view.lastStart?.step, 'diff_baseline');
		release.resolve(); await starting; assert.equal(assessment.view.state, 'active');
	});
	test('workspace failure reports a safe actionable cause, and Show Status cannot erase the failed prerequisite', async () => {
		const sensitive = 'dummy-password-and-private-path'; files.selectWorkspaces = async () => { throw new Error(sensitive); };
		await assessment.start(); assert.equal(starts, 0); assert.equal(uploadDialogs, 0); assert.equal(recording.isRecording, false);
		assert.equal(assessment.view.lastStart?.status, 'failed'); assert.equal(assessment.view.lastStart?.step, 'workspace_unavailable');
		await assessment.showStatus(); assert.equal(assessment.view.state, 'paired'); assert.equal(assessment.view.lastStart?.step, 'workspace_unavailable');
		const text = formatAssessmentStatus(assessment.view); assert.ok(text.includes('can be read')); assert.equal(text.includes(sensitive), false);
		assert.equal(JSON.stringify(steps).includes(sensitive), false); assert.equal((await store.load())!.serverStatus.startedAt, undefined);
	});
	test('unchanged open folders are not sufficient if tracker approval was discarded', async () => {
		const actual = files.selectWorkspaces.bind(files); files.selectWorkspaces = async selected => { await actual(selected); files.clearWorkspace(); };
		await assessment.start(); assert.equal(starts, 0); assert.equal(uploadDialogs, 0);
		assert.equal(assessment.view.lastStart?.step, 'workspace_not_approved'); assert.equal(recording.isRecording, false);
	});
	test('a workspace change or Stop during selection prevents late authorization and identifies the cancelled prerequisite', async () => {
		const actual = files.selectWorkspaces.bind(files); files.selectWorkspaces = async selected => { await actual(selected); folders = []; };
		await assessment.start(); assert.equal(assessment.view.lastStart?.step, 'workspace_changed'); assert.equal(starts, 0);
		folders = [folder]; files.selectWorkspaces = async selected => { await actual(selected); recording.stop(); };
		await assessment.start(); assert.equal(assessment.view.lastStart?.step, 'request_cancelled'); assert.equal(starts, 0); assert.equal(uploadDialogs, 0);
	});
	test('recording and upload refusal stay separate and never call Rails start', async () => {
		recordingConsent = false; await assessment.start(); assert.equal(assessment.view.lastStart?.step, 'recording_consent_declined'); assert.equal(uploadDialogs, 0); assert.equal(starts, 0);
		recordingConsent = true; uploadConsent = false; await assessment.start(); assert.equal(assessment.view.lastStart?.step, 'upload_consent'); assert.equal(starts, 0);
		assert.equal(recording.isRecording, false); assert.equal((await store.load())!.serverStatus.startedAt, undefined);
	});
	test('a new assessment after archival uses the same real preparation sequence with fresh consents and isolated recordings', async () => {
		await assessment.start(); const old = recording.sessionId!; await assessment.archive(async () => true); assert.equal(assessment.view.lastStart, undefined);
		await assessment.pair('SECOND-PAIR'); assert.equal(assessment.view.deadline, undefined); assert.equal(assessment.view.lastStart, undefined); sequence = [];
		await assessment.start(); assert.equal(assessment.view.state, 'active'); assert.notEqual(recording.sessionId, old); assert.equal(starts, 2); assert.equal(uploadDialogs, 2);
		assert.deepEqual(sequence, ['recording_confirmation', 'upload_confirmation', 'rails_start']); assert.equal(assessment.allowsDevelopmentUpload(old), false);
		assert.equal(await queue.prepareBatch(100, 100000, old), null); assert.equal((await store.load())!.connection.codingSessionId, '3');
	});
	test('manual Start Recording remains local and emits no Rails authorization diagnostics', async () => {
		await recording.start(); assert.equal(recording.isRecording, true); assert.equal(starts, 0); assert.equal(uploadDialogs, 0); assert.equal(assessment.view.state, 'paired');
		assert.equal(assessment.view.lastStart, undefined); assert.equal(steps.length, 0); assert.ok(files.getApprovedFolders().length);
	});
	test('reproduces the manual preparation log sequence, rejects adoption, then starts a fresh assessment after a safe local Stop', async () => {
		await recording.start(); const manual = recording.sessionId!;
		assert.deepEqual(prerequisiteCodes, ['recording_consent', 'workspace_approval', 'workspace_approved', 'local_storage', 'diff_baseline', 'assessment_authorization']);
		const event = createFileEvent({ sessionId: manual, source: 'vscode', workspaceId: workspaceId(), eventType: 'file.modified', payload: { relativePath: 'app.ts' } });
		await writer.write(event); await writer.flush();
		const before = structuredClone(await store.load()); await assessment.start();
		assert.equal(assessment.view.reason, 'recording_busy'); assert.equal(assessment.view.state, 'paired');
		assert.equal(assessment.view.lastStart?.step, 'manual_recording_active'); assert.equal(assessment.view.lastStart?.status, 'failed');
		assert.equal(starts, 0); assert.equal(uploadDialogs, 0); assert.equal(recording.sessionId, manual);
		assert.deepEqual(await store.load(), before); assert.equal(assessment.isAssociatedSession(manual), false);
		assert.ok(formatAssessmentStatus(assessment.view).includes('Stop Recording (Without Submitting)'));
		await stopRecordingCommand(recording, drain); assert.equal(assessment.view.state, 'paired');
		assert.deepEqual(await store.load(), before); assert.ok((await queue.getPending(100)).some(item => item.eventId === event.eventId));
		await assessment.start(); assert.equal(assessment.view.state, 'active'); assert.equal(starts, 1); assert.equal(uploadDialogs, 1);
		assert.notEqual(recording.sessionId, manual); assert.deepEqual((await store.load())!.localRecordingSessionIds, [recording.sessionId]);
		assert.equal(assessment.isAssociatedSession(manual), false);
		assert.ok((await queue.getPending(100)).some(item => item.eventId === event.eventId));
	});
	test('manual preparation in progress is diagnosed separately, and Stop cancels it before any Rails start', async () => {
		const entered = deferred(); const release = deferred(); const actual = files.selectWorkspaces.bind(files);
		files.selectWorkspaces = async selected => { entered.resolve(); await release.promise; await actual(selected); };
		const manual = recording.start(); await entered.promise; const before = structuredClone(await store.load());
		await assessment.start(); assert.equal(assessment.view.lastStart?.step, 'recording_start_pending');
		assert.equal(assessment.view.reason, 'recording_busy'); assert.equal(assessment.view.state, 'paired'); assert.deepEqual(await store.load(), before);
		recording.stop(); release.resolve(); await manual; await drain();
		assert.equal(recording.isRecording, false); assert.equal(starts, 0); assert.equal(uploadDialogs, 0);
		await assessment.start(); assert.equal(assessment.view.state, 'active'); assert.equal(starts, 1);
	});
	test('diagnostic descriptions are a fixed allowlist without connection, workspace or credential identifiers', () => {
		const text = describeAssessmentStart({ step: 'rails_start', status: 'failed', reason: 'authentication' });
		assert.ok(text.includes('HTTPS connectivity')); assert.equal(text.includes(workspaceId()), false); assert.equal(text.includes(root), false);
		for (const token of secrets.values()) { assert.equal(text.includes(token), false); }
	});
});
