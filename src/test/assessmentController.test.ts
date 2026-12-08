import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { RecordingController } from '../recording';
import { AssessmentController, type AssessmentEvidence, type AssessmentView } from '../assessmentController';
import { AssessmentConnectionStore, ASSESSMENT_METADATA_KEY, assessmentCredentialKey, type AssessmentMetadata } from '../assessmentStorage';
import { AssessmentApiError, MockAssessmentApiClient, UnavailableAssessmentApiClient } from '../assessmentApiClient';
import { RailsAssessmentApiClient } from '../railsAssessmentApiClient';
import { createAssessmentSetupCommands } from '../assessmentCommands';

suite('Assessment lifecycle foundation', () => {
	let controller: AssessmentController; let recording: RecordingController; let mock: MockAssessmentApiClient; let store: AssessmentConnectionStore;
	let state: Map<string, unknown>; let secrets: Map<string, string>; let views: AssessmentView[]; let serverTime: number;
	let recordingConsent: boolean; let uploadConsent: boolean; let recordingDialogs: number; let uploadDialogs: number;
	let starts: number; let submits: number; let flushes: number; let disables: number;
	let pending: number; let total: number; let missing: number; let failFlush: boolean; let evidence: AssessmentEvidence;
	let failSecretRead: boolean; let ignoreSecretWrite: boolean;
	function newRecording(onReview: () => void = () => {}): void {
		recording = new RecordingController({ text: '', command: '', tooltip: '', show() {}, dispose() {} }, async () => {
			recordingDialogs++; onReview(); return recordingConsent;
		});
	}
	function newController(clock?: () => { monotonic: bigint; wall: number }): void {
		controller = new AssessmentController(mock, store, recording, evidence, async host => { assert.equal(host, 'assessment.invalid'); uploadDialogs++; return uploadConsent; },
			view => views.push(view), 100, undefined, undefined, undefined, undefined, undefined, clock);
	}
	const metadata = () => state.get(ASSESSMENT_METADATA_KEY) as AssessmentMetadata;
	async function paired(): Promise<void> { await controller.pair('DUMMY-PAIR'); assert.equal(controller.view.state, 'paired'); }
	setup(async () => {
		state = new Map(); secrets = new Map(); views = []; serverTime = Date.parse('2030-01-01T00:00:00.000Z');
		recordingConsent = true; uploadConsent = true; recordingDialogs = 0; uploadDialogs = 0; starts = 0; submits = 0; flushes = 0; disables = 0;
		pending = 0; total = 0; missing = 0; failFlush = false;
		failSecretRead = false; ignoreSecretWrite = false;
		store = new AssessmentConnectionStore({ get: <T>(key: string, defaultValue?: T) => (state.get(key) ?? defaultValue) as T,
			keys: () => [...state.keys()],
			update: async (key, value) => { if (value === undefined) { state.delete(key); } else { state.set(key, structuredClone(value)); } } }, {
			get: async key => { if (failSecretRead) { throw new Error('Synthetic secure storage failure'); } return secrets.get(key); },
			store: async (key, value) => { if (!ignoreSecretWrite) { secrets.set(key, value); } },
			delete: async key => { secrets.delete(key); }
		});
		mock = new MockAssessmentApiClient(() => new Date(serverTime)); mock.seedInvitation('DUMMY-PAIR', '42');
		const start = mock.startOrResume.bind(mock); mock.startOrResume = async (...args) => {
			starts++; assert.equal(recording.isRecording, false); return start(...args);
		};
		const submit = mock.submit.bind(mock); mock.submit = async (...args) => { submits++; assert.equal(recording.isRecording, false); return submit(...args); };
		evidence = { flushStopped: async () => { flushes++; if (failFlush) { throw new AssessmentApiError('storage'); } },
			getStatus: async () => ({ totalEvents: total, pendingEvents: pending, missingSessions: missing }), disableDevelopmentUploads: async () => { disables++; } };
		newRecording(); newController(); await controller.initialize();
	});
	teardown(async () => { await controller.dispose(); recording.dispose(); });

	test('guided setup skips start on wrong code, preserves pairing on review cancel, and retries without another code', async () => {
		await controller.dispose(); recording.dispose();
		newRecording(() => {
			if (!recordingConsent) { controller.reportStartPrerequisite('recording_consent_declined'); }
		});
		newController(); await controller.initialize();
		const codes = [undefined, 'WRONG-CODE', ' DUMMY-PAIR '];
		const warnings: string[] = []; const messages: string[] = [];
		const setup = createAssessmentSetupCommands(controller, true, {
			readCode: async options => { assert.equal(options.password, true); assert.match(options.title!, /Set Up Assessment/); return codes.shift(); },
			confirmMock: async () => true,
			info: message => messages.push(message),
			warn: message => warnings.push(message),
			recoverStart: async () => false
		});
		await setup.setup();
		assert.equal(controller.hasUnfinishedConnection, false);
		await setup.setup();
		assert.match(warnings.at(-1)!, /Enter DEMO-ASSESSMENT/);
		assert.equal(starts, 0);
		assert.equal(recordingDialogs, 0);

		recordingConsent = false;
		await setup.setup();
		assert.equal(controller.hasUnfinishedConnection, true);
		assert.equal(starts, 0);
		assert.equal(controller.view.deadline, undefined);
		assert.equal(recording.isRecording, false);
		assert.match(messages.at(-1)!, /review permissions again/);

		recordingConsent = true;
		await setup.setup();
		assert.equal(recordingDialogs, 2);
		assert.equal(starts, 1);
		assert.equal(recording.isRecording, true);
		const deadline = controller.view.deadline!;
		assert.ok(deadline);
		assert.match(messages.at(-1)!, /assessment is active.*Deadline/);
		await setup.setup();
		assert.equal(starts, 1);
		assert.equal(controller.view.deadline, deadline);
	});

	test('guided setup on an existing connection opens only one review and respects pending submission', async () => {
		await paired();
		const messages: string[] = [];
		const offers: string[] = [];
		const setup = createAssessmentSetupCommands(controller, false, {
			readCode: async () => assert.fail('An existing connection must skip the code prompt'),
			confirmMock: async () => assert.fail('An existing connection must skip mock confirmation'),
			info: message => messages.push(message),
			offerAiChat: message => offers.push(message),
			warn: message => assert.fail(message),
			recoverStart: async recovery => assert.fail(recovery.message)
		});
		await Promise.all([setup.setup(), setup.setup()]);
		assert.equal(recordingDialogs, 1);
		assert.equal(starts, 1);
		assert.deepEqual(offers.length, 1);
		assert.match(offers[0], /Assessment is active.*Deadline/);
		pending = 1; total = 1;
		await controller.stopAndSubmit();
		assert.equal(controller.view.state, 'submission_pending');
		await setup.setup();
		assert.equal(starts, 1);
		assert.equal(offers.length, 1);
		assert.match(messages.at(-1)!, /Show Assessment Status/);
	});

	test('guided setup offers a connection retry before review and starts only after a fresh check', async () => {
		await paired();
		const getStatus = mock.getStatus.bind(mock);
		let statusChecks = 0;
		mock.getStatus = async (...args) => {
			if (++statusChecks === 1) { throw new AssessmentApiError('unavailable'); }
			return getStatus(...args);
		};
		let retries = 0;
		const setup = createAssessmentSetupCommands(controller, true, {
			readCode: async () => assert.fail('Retry must retain the paired connection'),
			confirmMock: async () => assert.fail('Retry must retain the paired connection'),
			info: () => {},
			warn: message => assert.fail(message),
			recoverStart: async recovery => {
				assert.equal(recovery.action, 'Retry Connection');
				assert.match(recovery.message, /Could not reach the assessment server/);
				assert.equal(starts, 0);
				assert.equal(recordingDialogs, 0);
				assert.equal(controller.view.deadline, undefined);
				retries++;
				return true;
			}
		});
		await setup.setup();
		assert.equal(retries, 1);
		assert.equal(recordingDialogs, 1);
		assert.equal(starts, 1);
		assert.equal(controller.view.state, 'active');
	});

	test('exposes the configured Rails mode before pairing without creating a connection or sending requests', async () => {
		await controller.dispose();
		let requests = 0;
		const api = new RailsAssessmentApiClient('https://assessment.invalid', { send: async () => { requests++; throw new Error('Unexpected request'); } });
		controller = new AssessmentController(api, store, recording, evidence, async () => true, view => views.push(view));
		try {
			await controller.initialize(); await controller.showStatus();
			assert.equal(controller.mode, 'rails'); assert.equal(controller.view.state, 'unpaired');
			assert.equal(controller.view.mode, 'rails'); assert.equal(views.at(-1)?.mode, 'rails');
			assert.equal(controller.view.uploadConsent, false); assert.equal(recording.isRecording, false);
			assert.equal(requests, 0); assert.equal(state.size, 0); assert.equal(secrets.size, 0);
		} finally { api.dispose(); }
	});

	test('pairing preserves Rails identity, writes only allowlisted metadata and stores credentials only in SecretStorage', async () => {
		await paired(); assert.equal(recording.isRecording, false); assert.equal(metadata().connection.codingSessionId, '42');
		assert.equal(secrets.size, 1); const serialized = JSON.stringify([...state]);
		assert.equal(serialized.includes('DUMMY-PAIR'), false); for (const value of secrets.values()) { assert.equal(serialized.includes(value), false); }
		assert.equal(JSON.stringify(controller.view).includes('42'), false); assert.equal(recordingDialogs, 0);
	});
	test('migration retains the active connection and verifies stored credentials before clearing legacy state', async () => {
		await paired();
		const previous = structuredClone(metadata());
		const activeKey = assessmentCredentialKey(previous.credentialId);
		const olderId = randomUUID();
		const olderKey = assessmentCredentialKey(olderId);
		state.set(activeKey, secrets.get(activeKey)!);
		secrets.delete(activeKey);
		state.set(olderKey, 'synthetic-older-credential');
		secrets.set(olderKey, 'synthetic-secure-credential');

		failSecretRead = true;
		assert.equal(await store.migrateLegacyCredentials(), 2);
		assert.equal(state.has(activeKey), true);
		assert.equal(state.has(olderKey), true);
		await assert.rejects(store.getCredential(previous.credentialId), { code: 'storage' });

		failSecretRead = false;
		ignoreSecretWrite = true;
		assert.equal(await store.migrateLegacyCredentials(), 1);
		assert.equal(state.has(activeKey), true);
		assert.equal(state.has(olderKey), false);
		assert.equal(await store.getCredential(olderId), 'synthetic-secure-credential');

		ignoreSecretWrite = false;
		await controller.dispose(); recording.dispose(); newRecording(); newController();
		await controller.initialize();
		assert.equal(controller.view.state, 'paired');
		assert.deepEqual(metadata(), previous);
		assert.equal(state.has(activeKey), false);
		assert.ok(secrets.has(activeKey));
		assert.equal(await store.migrateLegacyCredentials(), 0);
	});
	test('unverified secure writes leave no local pairing and a fresh code can retry', async () => {
		ignoreSecretWrite = true;
		await controller.pair('DUMMY-PAIR');
		assert.equal(controller.view.reason, 'storage');
		assert.equal(controller.hasUnfinishedConnection, false);
		assert.equal(state.size, 0);

		ignoreSecretWrite = false;
		mock.seedInvitation('FRESH-PAIR', '43');
		await controller.pair('FRESH-PAIR');
		assert.equal(controller.view.state, 'paired');
		assert.equal(state.size, 1);
	});
	test('credential deletion clears both the secure entry and any pending legacy copy', async () => {
		const id = randomUUID();
		const key = assessmentCredentialKey(id);
		state.set(key, 'synthetic-legacy-credential');
		secrets.set(key, 'synthetic-secure-credential');
		await store.deleteCredential(id);
		assert.equal(state.has(key), false);
		assert.equal(await store.getCredential(id), undefined);
		assert.equal(await store.migrateLegacyCredentials(), 0);
	});
	test('rejected/unclaimed pairing never creates context or starts recording', async () => {
		mock.seedInvitation('UNCLAIMED', '43', false); await controller.pair('UNCLAIMED');
		assert.equal(controller.view.reason, 'rejected'); assert.equal(state.size, 0); assert.equal(recording.isRecording, false);
		await controller.start(); assert.equal(starts, 0); assert.equal(recordingDialogs, 0);
	});
	test('unavailable backend fails closed and does not invent a session', async () => {
		await controller.dispose(); controller = new AssessmentController(new UnavailableAssessmentApiClient(), store, recording, evidence, async () => true);
		await controller.initialize(); await controller.pair('DUMMY-PAIR'); await controller.start();
		assert.equal(recording.isRecording, false); assert.equal(state.size, 0); assert.equal(secrets.size, 0);
	});
	test('recording refusal makes no start request; upload refusal also prevents authorization and capture', async () => {
		await paired(); recordingConsent = false; await controller.start(); assert.equal(starts, 0); assert.equal(uploadDialogs, 0);
		recordingConsent = true; uploadConsent = false; await controller.start();
		assert.equal(starts, 0); assert.equal(recording.isRecording, false); assert.equal(controller.view.reason, 'consent_required');
	});
	test('server authorizes and binds a different local UUID before collectors start; concurrent/repeated starts are idempotent', async () => {
		await paired(); const first = controller.start(); assert.equal(first, controller.start()); await first; await controller.start();
		assert.equal(starts, 1); assert.equal(recordingDialogs, 1); assert.equal(uploadDialogs, 1); assert.equal(disables, 1);
		assert.equal(controller.view.state, 'active'); assert.notEqual(recording.sessionId, '42');
		assert.deepEqual(metadata().localRecordingSessionIds, [recording.sessionId]);
		assert.deepEqual(metadata().serverStatus.localRecordingSessionIds, [recording.sessionId]);
		assert.ok(views.some(view => view.state === 'starting')); assert.equal(controller.allowsDevelopmentUpload(recording.sessionId!), false);
		assert.equal(controller.allowsDevelopmentUpload(randomUUID()), true);
	});
	test('stops capture at the server deadline using a local monotonic timer without resetting it', async () => {
		await paired(); const start = mock.startOrResume.bind(mock);
		mock.startOrResume = async (...args) => ({ ...await start(...args), deadline: new Date(serverTime + 40).toISOString() });
		await controller.start(); const deadline = metadata().serverStatus.deadline;
		await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error('Capture did not stop at deadline')), 1000);
			const listener = recording.addLifecycleListener({ prepare: async () => {}, started: () => {}, cancelled: () => {}, stopped: () => { clearTimeout(timeout); listener.dispose(); resolve(); } });
		});
		assert.equal(recording.isRecording, false); assert.equal(controller.view.state, 'recovery');
		assert.equal(controller.view.captureRecovery, 'submit'); assert.equal(controller.view.submissionRequested, undefined);
		assert.equal(metadata().serverStatus.deadline, deadline); assert.equal(submits, 0);
	});

	test('rechecks the countdown after clock changes and sleep without changing the official deadline', async () => {
		await controller.dispose(); recording.dispose();
		const clock = { monotonic: 0n, wall: Date.parse('2040-01-01T00:00:00Z') };
		newRecording(); newController(() => ({ ...clock }));
		await controller.initialize(); await paired(); await controller.start();
		const deadline = controller.view.deadline;
		assert.equal(controller.view.remainingMsEstimate, 3_600_000);

		clock.monotonic += 60_000_000_000n;
		clock.wall += 60_000;
		serverTime += 60_000;
		assert.equal(controller.view.remainingMsEstimate, 3_540_000);

		clock.wall -= 2 * 60_000;
		assert.equal(controller.view.remainingMsEstimate, undefined);
		const getStatus = mock.getStatus.bind(mock);
		mock.getStatus = async () => { throw new AssessmentApiError('unavailable'); };
		await controller.checkDeadlineClock();
		assert.equal(controller.view.remainingMsEstimate, undefined);
		assert.equal(recording.isRecording, true);
		mock.getStatus = getStatus;
		await controller.checkDeadlineClock();
		assert.equal(controller.view.remainingMsEstimate, 3_540_000);

		// Some hosts stop advancing the monotonic clock while the machine sleeps.
		clock.wall += 3_550_000; serverTime += 3_550_000;
		assert.equal(controller.view.remainingMsEstimate, undefined);
		await controller.checkDeadlineClock();
		assert.equal(recording.isRecording, false);
		assert.equal(controller.view.captureRecovery, 'submit');
		assert.equal(controller.view.deadline, deadline);
		assert.equal(starts, 1); assert.equal(submits, 0);
	});

	test('a paused recording switches to first submission as the original deadline passes', async () => {
		await paired(); const start = mock.startOrResume.bind(mock);
		mock.startOrResume = async (...args) => ({ ...await start(...args), deadline: new Date(serverTime + 60).toISOString() });
		await controller.start();
		controller.reportCaptureInterruption(recording.sessionId!, 'timeout'); recording.stop();
		assert.equal(controller.view.captureRecovery, 'resume');
		assert.equal(controller.view.reason, 'unavailable');
		assert.equal(controller.view.submissionRequested, undefined);
		await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(() => { watch.dispose(); reject(new Error('Deadline did not update the paused view')); }, 1000);
			const watch = controller.observeView(view => {
				if (view.captureRecovery === 'submit') { clearTimeout(timeout); watch.dispose(); resolve(); }
			});
		});
		assert.equal(submits, 0);
	});

	test('network start failure and missing authentication never activate recording', async () => {
		await paired(); mock.startOrResume = async () => { throw new Error('PRIVATE_NETWORK_DETAIL'); }; await controller.start();
		assert.equal(recording.isRecording, false); assert.equal(controller.view.state, 'recovery');
		secrets.clear(); await controller.start(); assert.equal(controller.view.reason, 'authentication');
		assert.equal(JSON.stringify(views).includes('PRIVATE_NETWORK_DETAIL'), false);
	});
	test('stop drains before checking delivery; pending/missing evidence never calls finalize', async () => {
		await paired(); await controller.start(); pending = 2; total = 2; await controller.stopAndSubmit();
		assert.equal(recording.isRecording, false); assert.equal(controller.view.state, 'submission_pending'); assert.equal(submits, 0); assert.ok(flushes > 0);
		pending = 0; missing = 1; await controller.stopAndSubmit(); assert.equal(submits, 0);
		await controller.start(); assert.equal(recording.isRecording, false); assert.equal(starts, 1);
	});
	test('only acknowledged evidence plus explicit server finalization reaches submitted', async () => {
		await paired(); await controller.start(); total = 3; mock.setAcceptedEventCount('42', 3);
		await controller.stopAndSubmit(); assert.equal(controller.view.state, 'submitted'); assert.equal(submits, 1);
		assert.ok(views.some(view => view.state === 'stopping')); await controller.stopAndSubmit(); assert.equal(submits, 1);
	});
	test('publishes submission progress while real work is pending, then clears the running flag on completion', async () => {
		await paired(); await controller.start(); const requestId = metadata().submitRequestId;
		let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
		let saving!: () => void; const entered = new Promise<void>(resolve => { saving = resolve; });
		const original = evidence.flushStopped;
		evidence.flushStopped = async id => { saving(); await gate; await original(id); };
		const progress: AssessmentView[] = []; const subscription = controller.observeView(view => progress.push(view));
		const work = controller.stopAndSubmit(); await entered;
		assert.equal(controller.view.submissionInProgress, true); assert.equal(controller.view.lastSubmission?.step, 'flush_capture');
		assert.equal(controller.view.state, 'submission_pending'); assert.equal(submits, 0);
		// Status is readable immediately without sharing/waiting for the blocked submission or making new server calls.
		try { await controller.showStatus(); assert.equal(controller.view.lastSubmission?.step, 'flush_capture'); }
		finally { release(); }
		await work;
		assert.ok(progress.some(view => view.submissionInProgress && view.lastSubmission?.step === 'reconcile_evidence'));
		assert.equal(progress.at(-1)?.submissionInProgress, undefined); assert.equal(progress.at(-1)?.state, 'submitted');
		assert.equal(metadata().submitRequestId, requestId);
		subscription.dispose(); const count = progress.length; await controller.showStatus(); assert.equal(progress.length, count);
	});
	test('progress observers cannot change submission; failure is idle and retry preserves the original request', async () => {
		await paired(); await controller.start(); const requestId = metadata().submitRequestId;
		const subscription = controller.observeView(() => { throw new Error('PRIVATE_OBSERVER_DATA'); });
		failFlush = true; await controller.stopAndSubmit();
		assert.equal(controller.view.submissionInProgress, undefined); assert.equal(controller.view.lastSubmission?.status, 'failed');
		assert.equal(controller.view.reason, 'storage'); assert.equal(recording.isRecording, false); assert.equal(submits, 0);
		failFlush = false; await controller.stopAndSubmit(); subscription.dispose();
		assert.equal(controller.view.state, 'submitted'); assert.equal(metadata().submitRequestId, requestId);
		assert.equal(JSON.stringify(views).includes('PRIVATE_OBSERVER_DATA'), false);
	});
	test('local queue failure preserves pending submission and prevents finalization', async () => {
		await paired(); await controller.start(); failFlush = true; await controller.stopAndSubmit();
		assert.equal(controller.view.state, 'submission_pending'); assert.equal(controller.view.reason, 'storage'); assert.equal(submits, 0);
		assert.equal(recording.isRecording, false);
	});
	test('lost finalize response retries the same persisted request and never reports false success', async () => {
		await paired(); await controller.start(); const real = mock.submit.bind(mock); const requestId = metadata().submitRequestId;
		mock.submit = async (...args) => { await real(...args); throw new Error('lost response'); };
		await controller.stopAndSubmit(); assert.equal(controller.view.state, 'submission_pending');
		mock.submit = real; await controller.showStatus(); assert.equal(controller.view.state, 'submitted');
		assert.equal(metadata().submitRequestId, requestId);
	});
	test('server submitted status cannot hide unacknowledged or missing local evidence', async () => {
		await paired(); await controller.start(); const original = mock.getStatus.bind(mock);
		mock.getStatus = async (...args) => ({ ...await original(...args), state: 'submitted' }); pending = 1; total = 1;
		await controller.showStatus(); assert.equal(controller.view.state, 'submission_pending'); assert.equal(recording.isRecording, false);
	});
	test('restart resumes the same Rails attempt with fresh consent and an unchanged server deadline', async () => {
		await paired(); await controller.start(); const oldLocal = recording.sessionId; const deadline = controller.view.deadline;
		await controller.dispose(); recording.dispose(); serverTime += 60000; newRecording(); newController(); await controller.initialize();
		assert.equal(controller.view.state, 'recovery'); assert.equal(recording.isRecording, false); assert.equal(controller.view.uploadConsent, false);
		await controller.start(); assert.equal(controller.view.state, 'active'); assert.equal(metadata().connection.codingSessionId, '42');
		assert.equal(controller.view.deadline, deadline); assert.notEqual(recording.sessionId, oldLocal);
		assert.equal(recordingDialogs, 2); assert.equal(uploadDialogs, 2); assert.equal(metadata().localRecordingSessionIds.length, 2);
		assert.equal(controller.view.remainingMsAtLastCheck, 3540000);
	});
	test('restart with submission pending never restarts recording; failed status stays recoverable', async () => {
		await paired(); await controller.start(); pending = 1; total = 1; await controller.stopAndSubmit();
		await controller.dispose(); recording.dispose(); newRecording(); newController(); await controller.initialize();
		await controller.start(); assert.equal(recording.isRecording, false); assert.equal(starts, 1);
		mock.getStatus = async () => { throw new Error('offline'); }; await controller.showStatus(); assert.equal(controller.view.state, 'submission_pending');
	});
	test('status refresh preserves the failed submission step and reason instead of claiming progress', async () => {
		await paired(); await controller.start(); const requestId = metadata().submitRequestId;
		failFlush = true; await controller.stopAndSubmit();
		assert.deepEqual(controller.view.lastSubmission, { step: 'flush_capture', status: 'failed', reason: 'storage' });
		await controller.showStatus(); await controller.showStatus();
		assert.equal(controller.view.state, 'submission_pending'); assert.equal(controller.view.reason, 'storage');
		assert.equal(controller.view.lastSubmission?.step, 'flush_capture'); assert.equal(submits, 0);
		assert.equal(metadata().submitRequestId, requestId); assert.equal(recording.isRecording, false);
		failFlush = false; await controller.stopAndSubmit();
		assert.equal(controller.view.state, 'submitted'); assert.equal(controller.view.lastSubmission?.status, 'submitted');
		assert.equal(metadata().submitRequestId, requestId);
	});
	test('provider failures expose only a safe finalization stage and code, never exception content', async () => {
		await paired(); await controller.start();
		mock.submit = async () => { throw new Error('DUMMY_PRIVATE_TOKEN_AND_CONTENT'); };
		await controller.stopAndSubmit();
		assert.deepEqual(controller.view.lastSubmission, { step: 'finalize', status: 'failed', reason: 'unavailable' });
		await controller.showStatus(); assert.equal(controller.view.reason, 'unavailable');
		assert.equal(JSON.stringify(controller.view).includes('DUMMY_PRIVATE_TOKEN_AND_CONTENT'), false);
	});
	test('an idle pending submission after restart requires recovery rather than claiming an active operation', async () => {
		await paired(); await controller.start(); pending = 1; total = 1; await controller.stopAndSubmit();
		await controller.dispose(); recording.dispose(); newRecording(); newController(); await controller.initialize();
		await controller.showStatus(); assert.equal(controller.view.state, 'submission_pending');
		assert.equal(controller.view.submissionRequested, true);
		assert.equal(controller.view.captureRecovery, undefined);
		assert.equal(controller.view.reason, 'recovery_required'); assert.equal(recording.isRecording, false);
	});
	test('throwing diagnostic observers cannot block submission or expose sensitive exception text', async () => {
		await controller.dispose();
		controller = new AssessmentController(mock, store, recording, evidence, async () => true, () => {}, 100,
			undefined, undefined, undefined, undefined, () => { throw new Error('PRIVATE_DIAGNOSTIC'); });
		await controller.initialize(); await paired(); await controller.start(); await controller.stopAndSubmit();
		assert.equal(controller.view.state, 'submitted'); assert.equal(controller.view.lastSubmission?.status, 'submitted');
		assert.equal(JSON.stringify(controller.view).includes('PRIVATE_DIAGNOSTIC'), false);
	});
	test('server deadline changes or mismatched IDs are rejected; the local clock never extends the deadline', async () => {
		await paired(); await controller.start(); const deadline = controller.view.deadline; const original = mock.getStatus.bind(mock);
		mock.getStatus = async (...args) => ({ ...await original(...args), deadline: '2030-01-01T02:00:00.000Z' });
		await controller.showStatus(); assert.equal(controller.view.reason, 'protocol'); assert.equal(controller.view.deadline, deadline); assert.equal(recording.isRecording, false);
		mock.getStatus = async (...args) => ({ ...await original(...args), codingSessionId: '99' });
		await controller.start(); assert.equal(controller.view.reason, 'protocol'); assert.equal(recording.isRecording, false);
	});
	test('expired server state stops local capture and cannot reset the deadline', async () => {
		await paired(); await controller.start(); serverTime += 3600001; const deadline = controller.view.deadline;
		await controller.showStatus(); assert.equal(recording.isRecording, false); assert.equal(controller.view.reason, 'session_ended');
		await controller.start(); assert.equal(starts, 1); assert.equal(controller.view.deadline, deadline);
	});
	test('manual development recording remains independent and cannot be adopted as an assessment', async () => {
		await recording.start(); const local = recording.sessionId; await controller.pair('DUMMY-PAIR');
		assert.equal(controller.view.reason, 'recording_busy'); assert.equal(recording.sessionId, local);
		recording.stop(); await paired(); await recording.start(); await controller.start();
		assert.equal(controller.view.reason, 'recording_busy'); assert.equal(starts, 0); assert.equal(recording.isRecording, true);
	});
	test('a manual recording that starts during server-status lookup is rejected by the second guard without creating a binding', async () => {
		await paired(); const before = structuredClone(metadata()); const original = mock.getStatus.bind(mock);
		mock.getStatus = async (...args) => { await recording.start(); return original(...args); };
		await controller.start(); const manual = recording.sessionId!;
		assert.equal(controller.view.reason, 'recording_busy'); assert.equal(controller.view.lastStart?.step, 'manual_recording_active');
		assert.equal(controller.view.state, 'paired'); assert.equal(starts, 0); assert.equal(uploadDialogs, 0);
		assert.equal(controller.isAssociatedSession(manual), false); assert.deepEqual(metadata().localRecordingSessionIds, []);
		assert.equal(metadata().submitRequestId, before.submitRequestId); assert.equal(metadata().serverStatus.startedAt, undefined);
	});
	test('revocation invalidates delayed consent and never starts recording', async () => {
		await controller.dispose(); let approve!: (yes: boolean) => void; let opened!: () => void;
		const visible = new Promise<void>(resolve => { opened = resolve; });
		controller = new AssessmentController(mock, store, recording, evidence, () => { opened(); return new Promise(resolve => { approve = resolve; }); });
		await controller.initialize(); await paired(); const starting = controller.start(); await visible; controller.revokeUploadConsent(); approve(true); await starting;
		assert.equal(recording.isRecording, false); assert.equal(starts, 0); assert.equal(controller.view.uploadConsent, false);
	});
	test('bounded request timeout prevents a hung backend from activating recording', async () => {
		await paired(); mock.startOrResume = async () => new Promise(() => {}); await controller.start();
		assert.equal(recording.isRecording, false); assert.equal(controller.view.reason, 'unavailable');
	});

	test('Stop during delayed recording/upload consent cancels start without creating a timer or submission', async () => {
		await controller.dispose(); let accept!: (value: boolean) => void; let opened!: () => void;
		const visible = new Promise<void>(resolve => { opened = resolve; });
		controller = new AssessmentController(mock, store, recording, evidence, () => { opened(); return new Promise(resolve => { accept = resolve; }); });
		await controller.initialize(); await paired(); const starting = controller.start(); await visible;
		const stopping = controller.stopAndSubmit(); accept(true); await starting; await stopping;
		assert.equal(recording.isRecording, false); assert.equal(starts, 0); assert.equal(submits, 0);
		assert.equal(controller.view.state, 'paired'); assert.equal(controller.view.deadline, undefined);
	});

	test('a lost start response recovers its durable binding without resetting the server timer', async () => {
		await paired(); const actual = mock.startOrResume.bind(mock);
		mock.startOrResume = async (...args) => { await actual(...args); throw new Error('lost start response'); };
		await controller.start(); assert.equal(recording.isRecording, false); assert.equal(controller.view.state, 'recovery');
		await controller.dispose(); recording.dispose(); serverTime += 60000; mock.startOrResume = actual; newRecording(); newController(); await controller.initialize();
		assert.equal(controller.view.deadline, '2030-01-01T01:00:00.000Z');
		await controller.start(); assert.equal(controller.view.state, 'active'); assert.equal(controller.view.deadline, '2030-01-01T01:00:00.000Z');
		assert.equal(metadata().localRecordingSessionIds.length, 2);
	});
	test('storage failure before server binding aborts start without recording', async () => {
		await paired(); store.save = async () => { throw new Error('PRIVATE_STORAGE'); }; await controller.start();
		assert.equal(recording.isRecording, false); assert.equal(starts, 0); assert.equal(controller.view.reason, 'storage');
		assert.equal(JSON.stringify(views).includes('PRIVATE_STORAGE'), false);
	});
	test('malformed persisted connection metadata fails closed without leaking values', async () => {
		await controller.dispose(); state.set(ASSESSMENT_METADATA_KEY, { version: 1, connection: { apiOrigin: 'https://user:PRIVATE@host' } });
		newController(); await controller.initialize(); assert.equal(controller.view.reason, 'storage');
		assert.equal(controller.allowsDevelopmentUpload(randomUUID()), false); assert.equal(JSON.stringify(controller.view).includes('PRIVATE'), false);
	});
});
