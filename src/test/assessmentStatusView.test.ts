import * as assert from 'node:assert/strict';
import type { AssessmentView } from '../assessmentController';
import { canRefreshAssessmentOverview, describeAssessmentOverview } from '../assessmentStatusView';
import { formatAssessmentStatusBar } from '../assessmentSubmissionProgress';
import { taskBriefHtml } from '../assessmentTaskBriefView';

suite('Unified assessment status', () => {
	const deadline = '2030-01-01T10:30:00.000Z';
	const active: AssessmentView = { state: 'active', mode: 'rails', uploadConsent: true, deadline, serverTime: '2030-01-01T10:00:00.000Z' };
	const current = { hasConnection: true, canConnect: true, view: active };
	const pending: AssessmentView = { ...active, state: 'submission_pending', submissionRequested: true };

	test('shows the official deadline, active recording and optional AI together', () => {
		const overview = describeAssessmentOverview({ ...current, recordingId: 'active-recording' });
		assert.match(overview.deadline.label, /2030/);
		assert.match(overview.deadline.detail!, /last verified server status/);
		assert.equal(overview.recording.label, 'Recording');
		assert.match(overview.ai.detail!, /optional/);
		assert.equal(overview.submission.label, 'Not started');
		assert.deepEqual(overview.actions, ['connect', 'submit']);
		assert.equal(overview.connectLabel, 'Connect AI Chat');
		assert.deepEqual(describeAssessmentOverview({ ...current, recordingId: 'active-recording', canConnect: false }).actions, ['submit']);
	});

	test('offers the task brief only when the active recording has access and renders instructions as plain text', () => {
		assert.deepEqual(describeAssessmentOverview({ ...current, recordingId: 'active-recording', canViewTaskBrief: true }).actions,
			['connect', 'taskBrief', 'submit']);
		assert.ok(!describeAssessmentOverview({ ...current, view: pending, canViewTaskBrief: true }).actions.includes('taskBrief'));
		const starter = taskBriefHtml({ title: 'Task <details>', versionNumber: 3, readme: '# Example\n<details>Text & examples</details>' });
		assert.match(starter, /Assigned version 3/);
		assert.match(starter, /&lt;details&gt;Text &amp; examples&lt;\/details&gt;/);
		assert.doesNotMatch(starter, /<details>|<script|<a\s/);
		assert.match(taskBriefHtml({ title: 'Legacy task', versionNumber: 4 }), /Task instructions are unavailable for this version/);
	});

	test('shows a countdown and a five-minute cue only during the assessment window', () => {
		assert.deepEqual(describeAssessmentOverview(current).remaining, { label: 'Waiting for verified server time', needsServerTime: true });
		const near = { ...active, remainingMsEstimate: 300_000 };
		assert.deepEqual(describeAssessmentOverview({ ...current, view: near }).remaining, { label: 'About 5 min left', nearDeadline: true });
		assert.match(formatAssessmentStatusBar(near), /About 5 min left/);
		for (const [remainingMsEstimate, label, nearDeadline] of [[300_001, 'About 6 min left', false], [1, 'Less than 1 min left', true]] as const) {
			assert.deepEqual(describeAssessmentOverview({ ...current, view: { ...active, remainingMsEstimate } }).remaining, { label, nearDeadline });
		}
		assert.deepEqual(describeAssessmentOverview({ ...current, view: { ...near, state: 'recovery', captureRecovery: 'submit' } }).remaining, { label: 'Deadline reached' });
		assert.equal(describeAssessmentOverview({ ...current, view: { ...near, state: 'submitted' } }).remaining, undefined);
		assert.equal(describeAssessmentOverview({ ...current, view: { ...pending, remainingMsEstimate: 10_000 } }).remaining, undefined);
	});

	test('reports connection and zero captured messages independently, then shows saved replies', () => {
		const source = { ...current, recordingId: 'active-recording', capture: { state: 'ready' as const, connectedSessions: 1,
			readers: [{ provider: 'cursor' as const, state: 'ready' as const }, { provider: 'codex' as const, state: 'interrupted' as const }],
			prompts: 0, responses: 0, countsLimited: false } };
		const waiting = describeAssessmentOverview(source).ai;
		assert.equal(describeAssessmentOverview(source).connectLabel, 'Connect Another AI Chat');
		assert.equal(waiting.label, 'Ready');
		assert.match(waiting.detail!, /Cursor \(ready\), Codex \(interrupted\)/);
		assert.match(waiting.detail!, /Waiting for the first captured message/);
		const captured = describeAssessmentOverview({ ...source, capture: { ...source.capture, prompts: 1, responses: 1 } }).ai;
		assert.match(captured.detail!, /1 prompt and 1 reply saved locally/);
		assert.doesNotMatch(captured.detail!, /Waiting/);
	});

	test('offers setup before starting and handles offline state without refreshing active capture', () => {
		const paired = { ...current, view: { state: 'paired' as const, mode: 'rails' as const, uploadConsent: false } };
		assert.deepEqual(describeAssessmentOverview(paired).actions, ['setup']);
		assert.equal(canRefreshAssessmentOverview(paired), true);
		const offline = { ...current, view: { ...active, uploadStatus: 'retry' }, recordingId: 'active-recording' };
		assert.equal(canRefreshAssessmentOverview(offline), false);
		assert.equal(canRefreshAssessmentOverview({ ...offline, view: { ...pending, reason: 'unavailable' } }), false);
		assert.match(describeAssessmentOverview(offline).submission.detail, /Check your connection/);
		assert.equal(describeAssessmentOverview(offline).recording.label, 'Recording');
	});

	test('shows in-flight upload and receipt verification without offering a duplicate action', () => {
		for (const [step, label] of [['drain_uploads', 'Uploading approved evidence'], ['validate_receipt', 'Verifying the server submission receipt']] as const) {
			const overview = describeAssessmentOverview({ ...current, view: { ...pending, pendingEvents: 0, submissionInProgress: true,
				lastSubmission: { step, status: 'running' } } });
			assert.equal(overview.recording.label, 'Stopped');
			assert.equal(overview.submission.label, label);
			assert.deepEqual(overview.actions, []);
		}
	});

	test('keeps offline or pending uploads unconfirmed and offers retry only for recoverable issues', () => {
		const failed = describeAssessmentOverview({ ...current, view: { ...pending, reason: 'unavailable', pendingEvents: 0 } });
		assert.deepEqual(failed.actions, ['retry']);
		assert.match(failed.submission.detail, /Submission is not confirmed/);
		assert.match(failed.submission.detail, /0 evidence events pending at last check/);
		const pendingUpload = describeAssessmentOverview({ ...current, view: { ...pending, reason: 'evidence_pending', pendingEvents: 3 } });
		assert.deepEqual(pendingUpload.actions, ['retry']);
		assert.match(pendingUpload.submission.detail, /3 evidence events pending at last check/);
		const invalidReceipt = describeAssessmentOverview({ ...current, view: { ...pending, reason: 'protocol' } });
		assert.deepEqual(invalidReceipt.actions, []);
		assert.match(invalidReceipt.submission.detail, /receipt could not be verified/);
	});

	test('separates paused capture, first submission after expiry and prior submission intent', () => {
		const paused: AssessmentView = { ...active, state: 'recovery', captureRecovery: 'resume', reason: 'unavailable' };
		const resume = describeAssessmentOverview({ ...current, view: paused });
		assert.deepEqual(resume.actions, ['resume', 'submitEvidence']);
		assert.equal(resume.recording.label, 'Paused');
		assert.equal(resume.submission.label, 'Not started');
		assert.match(resume.notice, /Connection interrupted.*Resume Recording/);
		const ended = describeAssessmentOverview({ ...current, view: { ...paused, captureRecovery: 'submit', reason: 'session_ended' } });
		assert.deepEqual(ended.actions, ['submitEvidence']);
		assert.equal(ended.submission.label, 'Not started');
		assert.match(ended.notice, /capture deadline has passed/);
		assert.deepEqual(describeAssessmentOverview({ ...current, view: { ...paused, captureRecovery: 'blocked' } }).actions, []);
		assert.deepEqual(describeAssessmentOverview({ ...current, view: { ...pending, serverState: 'revoked' } }).actions, []);
	});

	test('shows verified completion from the controller and distinguishes a mock or archived assessment', () => {
		const submitted = { ...active, state: 'submitted' as const };
		const success = describeAssessmentOverview({ ...current, hasConnection: false, view: submitted });
		assert.deepEqual(success.submission, { label: 'Assessment submitted', detail: 'Server receipt verified.' });
		assert.deepEqual(success.actions, []);
		const mock = describeAssessmentOverview({ ...current, hasConnection: false, view: { ...submitted, mode: 'mock' } });
		assert.equal(mock.submission.label, 'Mock submission completed');
		assert.doesNotMatch(mock.submission.detail, /receipt/);
		const archived = describeAssessmentOverview({ ...current, hasConnection: false, view: { state: 'unpaired', mode: 'rails', uploadConsent: false,
			archivedCount: 2, archivedUnconfirmedCount: 1, lastSubmission: { step: 'finalize', status: 'failed' } } });
		assert.deepEqual(archived.submission, { label: 'Archived locally', detail: 'Submission unconfirmed.' });
		assert.deepEqual(archived.actions, ['pairNew']);
	});

	test('shows the archived verified receipt while offering a separate action to pair a new assessment', () => {
		const submittedAt = '2030-01-01T10:04:05.000Z';
		const archived: AssessmentView = { state: 'unpaired', mode: 'rails', uploadConsent: false,
			archivedCount: 2, archivedUnconfirmedCount: 1, lastVerifiedSubmissionAt: submittedAt };
		const idle = describeAssessmentOverview({ ...current, hasConnection: false, view: archived });
		assert.equal(idle.submission.label, 'Last submitted assessment');
		assert.match(idle.submission.detail, /Server receipt verified/);
		assert.ok(idle.submission.detail.includes(new Date(submittedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' })));
		assert.equal(idle.previousSubmission, undefined);
		assert.deepEqual(idle.actions, ['pairNew']);
		assert.equal(canRefreshAssessmentOverview({ ...current, hasConnection: false, view: archived }), false);

		const paired = describeAssessmentOverview({ ...current, view: { ...archived, state: 'paired' } });
		assert.equal(paired.submission.label, 'Not started');
		assert.deepEqual(paired.previousSubmission, idle.submission);
		assert.deepEqual(paired.actions, ['setup']);

		const attempting = describeAssessmentOverview({ ...current, view: { ...pending, lastVerifiedSubmissionAt: submittedAt } });
		assert.equal(attempting.submission.label, 'Needs attention');
		assert.deepEqual(attempting.previousSubmission, idle.submission);
		assert.deepEqual(attempting.actions, ['retry']);

		const mock = describeAssessmentOverview({ ...current, hasConnection: false, view: { ...archived, mode: 'mock' } });
		assert.equal(mock.submission.label, 'Archived locally');
		assert.equal(mock.previousSubmission, undefined);
		assert.doesNotMatch(mock.submission.detail, /receipt verified/);
	});
});
