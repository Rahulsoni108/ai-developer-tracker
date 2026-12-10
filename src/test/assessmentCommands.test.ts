import { GRANT_DISCLOSURE_COMMAND, STATUS_DISCLOSURE_COMMAND, REVOKE_DISCLOSURE_COMMAND } from '../assessmentDisclosureCommands';
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { ARCHIVE_ASSESSMENT_COMMAND, ASSESSMENT_STATUS_COMMAND, CONFIRM_ASSESSMENT_SUBMISSION_COMMAND, PAIR_ASSESSMENT_COMMAND, SET_UP_ASSESSMENT_COMMAND, START_ASSESSMENT_COMMAND, SUBMIT_ASSESSMENT_COMMAND, assessmentServerAddress, createAssessmentSetupCommands, formatAssessmentStatus } from '../assessmentCommands';
import type { AssessmentView } from '../assessmentController';
import { AI_CAPTURE_STATUS_COMMAND, CONNECT_AI_CHAT_COMMAND } from '../assessmentAiCaptureHealth';
import { describeAssessmentOverview } from '../assessmentStatusView';

suite('Assessment VS Code commands', () => {
	test('accepts a copied HTTPS origin and rejects additional URL components', () => {
		assert.equal(assessmentServerAddress('  https://assessment.example.test/  '), 'https://assessment.example.test');
		for (const value of ['ABCD-EFGH-JKLM-NPQR', 'http://assessment.example.test', 'https://assessment.example.test/api',
			'https://user@assessment.example.test', 'https://assessment.example.test/?key=value', 'https://assessment.example.test/#setup']) {
			assert.equal(assessmentServerAddress(value), undefined);
		}
	});
	test('prompts a fresh editor for the assessment server before asking for a pairing code', async () => {
		const controller = {
			mode: 'unavailable' as const, hasUnfinishedConnection: false, canReconnect: false,
			view: { state: 'unpaired' as const, uploadConsent: false },
			pair: async () => assert.fail('must not pair without a configured server'),
			start: async () => assert.fail('must not start without pairing'),
		};
		let prompts = 0;
		const commands = createAssessmentSetupCommands(controller, false, {
			configureServer: async () => { prompts++; },
			readCode: () => assert.fail('must not ask for a code during server setup'),
			confirmMock: async () => false,
			info: () => {}, warn: () => {}, recoverStart: async () => false,
		});
		await commands.setup();
		assert.equal(prompts, 1);
	});
	test('guided setup stops in the original multi-root window before reading a pairing code', async () => {
		const controller = {
			mode: 'rails' as const, hasUnfinishedConnection: false, canReconnect: false,
			view: { state: 'unpaired' as const, uploadConsent: false },
			pair: async () => assert.fail('Pairing belongs in the selected folder window'),
			start: async () => assert.fail('Starting belongs in the selected folder window'),
		};
		let selections = 0;
		const commands = createAssessmentSetupCommands(controller, false, {
			prepareWorkspace: async () => { selections++; return false; },
			readCode: () => assert.fail('Must not ask for a code in the multi-root window'),
			confirmMock: async () => false,
			info: () => {}, warn: () => {}, recoverStart: async () => false,
		});
		await commands.setup();
		assert.equal(selections, 1);
	});
	test('guided setup asks for a new code when Rails confirms expiry', async () => {
		const view: AssessmentView = { mode: 'rails', state: 'unpaired', uploadConsent: false };
		const controller = {
			mode: 'rails' as const, hasUnfinishedConnection: false, canReconnect: false, view,
			pair: async () => { view.state = 'error'; view.reason = 'pairing_code_expired'; },
			start: async () => assert.fail('Must not start after expiry'),
		};
		const warnings: string[] = [];
		const commands = createAssessmentSetupCommands(controller, false, {
			readCode: async () => 'ABCD-EFGH-JKLM-NPQR', confirmMock: async () => false,
			info: () => {}, warn: message => warnings.push(message), recoverStart: async () => false,
		});
		await commands.setup();
		assert.deepEqual(warnings, ['This pairing code has expired. Generate a new code on your verified assessment page and try again.']);
		assert.match(describeAssessmentOverview({ view, canConnect: false, hasConnection: false }).notice, /This pairing code has expired/);
	});
	test('registers assessment and archive commands and defaults to an unpaired non-recording state without a backend', async function () {
		this.timeout(15000);
		const findStatusTab = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).find(tab =>
			tab.label === 'Assessment Status' && tab.input instanceof vscode.TabInputWebview);
		let opened!: (tab: vscode.Tab) => void;
		const tabOpened = new Promise<vscode.Tab>(resolve => { opened = resolve; });
		const watch = vscode.window.tabGroups.onDidChangeTabs(() => {
			const tab = findStatusTab(); if (tab) { opened(tab); }
		});
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			const view = await vscode.commands.executeCommand<AssessmentView>(ASSESSMENT_STATUS_COMMAND);
			assert.equal(view!.state, 'unpaired'); assert.equal(view!.uploadConsent, false);
			const statusTab = findStatusTab() ?? await Promise.race([tabOpened, new Promise<void>(resolve => { timeout = setTimeout(resolve, 4000); })]);
			assert.ok(statusTab, 'expected the VS Code workbench to open the assessment status tab');
		} finally {
			clearTimeout(timeout); watch.dispose();
			const tab = findStatusTab(); if (tab) { await vscode.window.tabGroups.close(tab); }
		}
		const commands = await vscode.commands.getCommands();
		for (const command of [AI_CAPTURE_STATUS_COMMAND, CONNECT_AI_CHAT_COMMAND, GRANT_DISCLOSURE_COMMAND, STATUS_DISCLOSURE_COMMAND, REVOKE_DISCLOSURE_COMMAND, ARCHIVE_ASSESSMENT_COMMAND, ASSESSMENT_STATUS_COMMAND, SET_UP_ASSESSMENT_COMMAND, PAIR_ASSESSMENT_COMMAND, START_ASSESSMENT_COMMAND, SUBMIT_ASSESSMENT_COMMAND]) { assert.ok(commands.includes(command)); }
	});
	test('recording palette commands explicitly distinguish manual recording and stopping without submission', () => {
		const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'ai-developer-tracker'); assert.ok(extension);
		const commands = extension.packageJSON.contributes.commands as { command: string; title: string }[];
		assert.equal(commands.find(command => command.command === 'ai-developer-tracker.startRecording')!.title, 'AI Developer Tracker: Start Recording (Manual / Development)');
		assert.equal(commands.find(command => command.command === 'ai-developer-tracker.stopRecording')!.title, 'AI Developer Tracker: Stop Recording (Without Submitting)');
	});
	test('the submission shortcut targets confirmation and is inactive without an eligible recording', async () => {
		const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'ai-developer-tracker');
		assert.ok(extension);
		const binding = extension.packageJSON.contributes.keybindings.find((item: { command: string }) => item.command === CONFIRM_ASSESSMENT_SUBMISSION_COMMAND);
		assert.equal(binding.key, 'ctrl+k ctrl+shift+s');
		assert.equal(binding.mac, 'cmd+k cmd+shift+s');
		assert.match(binding.when, /aiDeveloperTracker\.assessmentCanSubmit/);
		await vscode.commands.executeCommand(CONFIRM_ASSESSMENT_SUBMISSION_COMMAND);
	});
	test('status text makes pending submission and mock timing limitations explicit without connection identifiers', () => {
		const text = formatAssessmentStatus({ state: 'submission_pending', submissionRequested: true, mode: 'mock', uploadConsent: false, pendingEvents: 2,
			serverTime: '2030-01-01T00:00:00Z', deadline: '2030-01-01T01:00:00Z' });
		assert.ok(text.includes('LOCAL MOCK ONLY')); assert.ok(text.includes('Submission is not confirmed'));
		assert.ok(text.includes('offline time is unverified')); assert.equal(text.includes('codingSessionId'), false);
	});
	test('status distinguishes configured but unpaired Rails from missing configuration', () => {
		const configured = formatAssessmentStatus({ state: 'unpaired', mode: 'rails', uploadConsent: false });
		assert.ok(configured.includes('Rails assessment API configured. Use Set Up Assessment to connect.'));
		assert.equal(configured.includes('Configure assessment.apiOrigin'), false);
		assert.equal(configured.includes('Rails assessment connected'), false);
		assert.ok(formatAssessmentStatus({ state: 'unpaired', uploadConsent: false }).includes('Configure assessment.apiOrigin'));
		assert.ok(formatAssessmentStatus({ state: 'unpaired', mode: 'mock', uploadConsent: false }).includes('LOCAL MOCK ONLY'));
	});
	test('pending submission displays the safe failed stage and an explicit recovery action', () => {
		const text = formatAssessmentStatus({ state: 'submission_pending', submissionRequested: true, mode: 'rails', uploadConsent: false, reason: 'recovery_required',
			lastSubmission: { step: 'freeze_manifest', status: 'failed', reason: 'recovery_required' } });
		assert.ok(text.includes('Last submission attempt: failed; step: freeze_manifest; code: recovery_required.'));
		assert.ok(text.includes('Retry Stop & Submit')); assert.equal(text.includes('submission is in progress'), false);
	});
	test('status distinguishes live submission, idle recovery and confirmed completion', () => {
		const pending: AssessmentView = { state: 'submission_pending', submissionRequested: true, mode: 'rails', uploadConsent: true,
			lastSubmission: { step: 'drain_uploads', status: 'running' } };
		assert.match(formatAssessmentStatus(pending), /^Assessment: submission needs recovery/);
		assert.match(formatAssessmentStatus({ ...pending, submissionInProgress: true }), /^Assessment: submitting — uploading approved evidence/);
		const submitted = formatAssessmentStatus({ state: 'submitted', mode: 'rails', uploadConsent: false });
		assert.match(submitted, /Server submission confirmed/); assert.match(submitted, /receipt was verified/);
		assert.equal(submitted.includes('Submission requires durable'), false);
	});
	test('archive status distinguishes retained unconfirmed evidence from active/submitted state without stale timing', () => {
		const text = formatAssessmentStatus({ state: 'unpaired', mode: 'rails', uploadConsent: false, archivedCount: 1, archivedUnconfirmedCount: 1 });
		assert.ok(text.includes('Ready to pair a new assessment')); assert.ok(text.includes('submission unconfirmed'));
		assert.ok(text.includes('does not submit')); assert.equal(text.includes('Server deadline'), false); assert.equal(text.includes('successfully submitted'), false);
		assert.ok(formatAssessmentStatus({ state: 'recovery', mode: 'rails', uploadConsent: false }).includes('Open Assessment Status for the next step'));
	});
	test('assessment status tooltip retains verified submission time after the archived connection is released', () => {
		const submittedAt = '2030-01-01T10:04:05.000Z';
		const text = formatAssessmentStatus({ state: 'unpaired', mode: 'rails', uploadConsent: false,
			archivedCount: 1, lastVerifiedSubmissionAt: submittedAt });
		assert.match(text, /Last submitted assessment\. Server receipt verified/);
		assert.ok(text.includes(new Date(submittedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' })));
		assert.doesNotMatch(text, /Server deadline/);
	});
	test('registers the assessment origin in the active manifest and reads the user setting through the activation key', async () => {
		const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'ai-developer-tracker');
		assert.ok(extension);
		const contributed = extension.packageJSON.contributes.configuration.properties['ai-developer-tracker.assessment.apiOrigin'];
		assert.equal(contributed.type, 'string'); assert.equal(contributed.scope, 'machine'); assert.equal(contributed.restricted, true);
		const configuration = vscode.workspace.getConfiguration('ai-developer-tracker.assessment');
		assert.equal(configuration.inspect<string>('apiOrigin')?.defaultValue, '');
		const previous = configuration.inspect<string>('apiOrigin')?.globalValue;
		try {
			await configuration.update('apiOrigin', 'https://assessment.invalid', vscode.ConfigurationTarget.Global);
			assert.equal(vscode.workspace.getConfiguration('ai-developer-tracker.assessment').inspect<string>('apiOrigin')?.globalValue, 'https://assessment.invalid');
		} finally { await configuration.update('apiOrigin', previous, vscode.ConfigurationTarget.Global); }
	});
});
