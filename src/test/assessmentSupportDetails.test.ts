import * as assert from 'node:assert/strict';
import type { AssessmentView } from '../assessmentController';
import { assessmentSupportDetails, copyAssessmentSupportPreview } from '../assessmentSupportDetails';

suite('Assessment support details', () => {
	const env = { appName: 'Cursor', trackerVersion: '0.0.1' };
	const failedStart: AssessmentView = {
		state: 'recovery', mode: 'rails', uploadConsent: false,
		lastStart: { step: 'workspace_required', status: 'failed', reason: 'consent_required' }
	};

	test('uses real diagnostic codes, editor type and installed Tracker version', () => {
		assert.equal(assessmentSupportDetails(failedStart, env),
			'Assessment support details\nSurface: Editor\nEditor: Cursor\nTracker version: 0.0.1\nStep: workspace_required\nReason: consent_required');
		const submission = assessmentSupportDetails({ ...failedStart, state: 'submission_pending', submissionRequested: true,
			lastSubmission: { step: 'drain_uploads', status: 'failed', reason: 'unavailable' } }, { ...env, appName: 'Visual Studio Code' });
		assert.match(submission!, /Editor: VS Code/);
		assert.match(submission!, /Step: drain_uploads\nReason: unavailable/);
		assert.doesNotMatch(submission!, /workspace_required/);
	});

	test('drops unknown diagnostics, raw context, IDs, file paths and credentials', () => {
		const secret = 'synthetic-OTP-token-code-/private/source.ts';
		const untrusted = {
			...failedStart, reason: secret, lastStart: { status: 'failed', step: secret, reason: secret },
			pairingCode: secret, credential: secret, evidence: secret, serverTime: secret, pendingEvents: 42
		} as unknown as AssessmentView;
		const preview = assessmentSupportDetails(untrusted, { appName: secret, trackerVersion: `0.0.1-${secret}` });
		assert.equal(preview, 'Assessment support details\nSurface: Editor\nEditor: Unknown\nTracker version: Unknown\nStep: start_assessment\nReason: unknown');
	});

	test('omits support details for active progress and verified completion', () => {
		for (const state of ['active', 'starting', 'submitted'] as const) {
			assert.equal(assessmentSupportDetails({ ...failedStart, state }, env), undefined);
		}
		assert.equal(assessmentSupportDetails({ ...failedStart, submissionInProgress: true }, env), undefined);
	});

	test('copies only a matching preview and reports clipboard failures safely', async () => {
		const current = assessmentSupportDetails(failedStart, env)!;
		const written: string[] = [];
		const write = async (value: string) => { written.push(value); };
		assert.match(await copyAssessmentSupportPreview('tampered or stale text', current, write), /changed/);
		assert.match(await copyAssessmentSupportPreview(current, undefined, write), /changed/);
		assert.equal(written.length, 0);
		assert.match(await copyAssessmentSupportPreview(current, current, write), /copied/);
		assert.deepEqual(written, [current]);
		assert.equal(await copyAssessmentSupportPreview(current, current, async () => { throw new Error('private clipboard failure'); }),
			'Clipboard unavailable. Select and copy the preview manually.');
	});
});
