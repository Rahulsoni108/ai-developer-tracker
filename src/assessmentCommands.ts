import { assessmentStartRecovery, describeAssessmentStart, OPEN_ASSESSMENT_FOLDER, type AssessmentStartRecovery } from './assessmentStartDiagnostics';
import * as vscode from 'vscode';
import type { AssessmentController, AssessmentView } from './assessmentController';
import { CONNECT_AI_CHAT_COMMAND, type AiCaptureHealthView } from './assessmentAiCaptureHealth';
import { createSubmissionCommand, describeArchivedSubmission, describeSubmission, formatAssessmentStatusBar } from './assessmentSubmissionProgress';
import { PAIRING_CODE_EXPIRED_MESSAGE, assessmentStatusActions, createAssessmentStatusPanel, describeAssessmentOverview } from './assessmentStatusView';
import { isRailsPairingCode } from './railsAssessmentApiClient';
import { validOrigin } from './evidenceApproval';
import { openAssessmentFolder } from './assessmentWorkspacePicker';
import { describeAssessmentDeadline } from './assessmentDeadline';
import { createAssessmentTaskBriefView } from './assessmentTaskBriefView';

export const ARCHIVE_ASSESSMENT_COMMAND = 'ai-developer-tracker.archiveAssessmentConnection';
export const SET_UP_ASSESSMENT_COMMAND = 'ai-developer-tracker.setUpAssessment';
export const PAIR_ASSESSMENT_COMMAND = 'ai-developer-tracker.pairAssessment';
export const START_ASSESSMENT_COMMAND = 'ai-developer-tracker.startAssessment';
export const SUBMIT_ASSESSMENT_COMMAND = 'ai-developer-tracker.stopAndSubmitAssessment';
export const CONFIRM_ASSESSMENT_SUBMISSION_COMMAND = 'ai-developer-tracker.confirmAssessmentSubmission';
export const ENABLE_ASSESSMENT_UPLOADS_COMMAND = 'ai-developer-tracker.enableAssessmentUploads';
export const REVOKE_ASSESSMENT_CREDENTIAL_COMMAND = 'ai-developer-tracker.revokeAssessmentCredential';
export const ASSESSMENT_STATUS_COMMAND = 'ai-developer-tracker.showAssessmentStatus';
export const VIEW_ASSESSMENT_TASK_BRIEF_COMMAND = 'ai-developer-tracker.viewTaskBrief';

interface AssessmentSetupUi {
	readCode(options: vscode.InputBoxOptions): Thenable<string | undefined>;
	confirmMock(): Promise<boolean>;
	configureServer?(): Promise<void>;
	prepareWorkspace?(): Promise<boolean>;
	warn(message: string): void;
	info(message: string): void;
	offerAiChat?(message: string): void;
	recoverStart(recovery: AssessmentStartRecovery): Promise<boolean>;
}

export function assessmentServerAddress(value: string): string | undefined {
	const address = value.trim().replace(/\/$/, '');
	return address.length <= 2048 && validOrigin(address) ? address : undefined;
}

export function createAssessmentSetupCommands(controller: Pick<AssessmentController, 'mode' | 'hasUnfinishedConnection' | 'canReconnect' | 'view' | 'pair' | 'start'>,
	mockEnabled: boolean, ui: AssessmentSetupUi) {
	let running = false;
	async function run(action: () => Promise<unknown>): Promise<void> {
		if (running) { return; }
		running = true;
		try { await action(); } finally { running = false; }
	}

	async function pair(title: string): Promise<boolean> {
		if (controller.mode === 'unavailable') {
			if (!controller.hasUnfinishedConnection && ui.configureServer) { await ui.configureServer(); }
			else { ui.warn('Set the trusted HTTPS assessment server in User settings and reload the editor.'); }
			return false;
		}
		const existingConnection = 'This IDE already has an assessment connection. Use Show Assessment Status to continue.';
		const reconnect = controller.canReconnect;
		if (controller.hasUnfinishedConnection && !reconnect) { ui.info(existingConnection); return false; }
		if (mockEnabled && !await ui.confirmMock()) { return false; }
		const code = await ui.readCode({
			title: reconnect ? 'Reconnect Assessment' : title + (mockEnabled ? ' (local mock)' : ' (Rails)'),
			password: true,
			prompt: mockEnabled ? 'Dummy pairing code: DEMO-ASSESSMENT. Never enter real credentials.'
				: reconnect ? 'Generate and enter a fresh pairing code from the verified page for this same assessment.'
					: 'Enter the pairing code shown on your assessment page after email verification.',
			ignoreFocusOut: true,
			validateInput: mockEnabled ? undefined : value => isRailsPairingCode(value.trim()) ? undefined
				: 'Enter the 16-character pairing code from your assessment page. The 6-digit email OTP is used in the browser.'
		});
		if (code === undefined) { return false; }
		if (controller.canReconnect !== reconnect || controller.hasUnfinishedConnection && !reconnect) { ui.info(existingConnection); return false; }
		await controller.pair(code.trim());
		const view = controller.view;
		if (view.reason === 'pairing_code_expired') {
			ui.warn(PAIRING_CODE_EXPIRED_MESSAGE);
		} else if (view.reason === 'rejected') {
			ui.warn(mockEnabled ? 'Enter DEMO-ASSESSMENT to pair the local mock assessment.'
				: reconnect ? 'Check the fresh code on the verified page for this same assessment. If the code was already used, generate a new one.'
					: 'Please check your pairing code and try again. Each code can be used once. If you already paired in another IDE, continue there.');
		} else if (view.reason === 'storage') {
			ui.warn('Could not save the assessment connection securely. Check this IDE’s SecretStorage and local storage access before trying again.');
		} else if (view.reason) {
			ui.warn('Could not pair the assessment. Open Show Assessment Status for details.');
		}
		return view.state === 'paired' && !view.reason;
	}

	async function start(guided = false): Promise<void> {
		for (;;) {
			await controller.start();
			const diagnostic = controller.view.lastStart;
			if (guided && diagnostic?.step === 'recording_consent_declined') {
				ui.info(controller.view.deadline ? 'Recording is paused. Choose Resume Recording when you are ready.'
					: 'Assessment is paired. Run Set Up Assessment to review permissions again when you are ready.');
				return;
			}
			if (diagnostic?.status !== 'failed' || !await ui.recoverStart(assessmentStartRecovery(diagnostic))) { return; }
		}
	}

	function showActive(view: AssessmentView): void {
		const deadline = view.deadline && new Date(view.deadline).toLocaleString();
		const message = (mockEnabled ? 'Local mock assessment is active.' : 'Assessment is active.')
			+ (deadline ? ` Deadline: ${deadline}.` : '');
		if (!mockEnabled && ui.offerAiChat) { ui.offerAiChat(message); }
		else { ui.info(message); }
	}

	async function setup(): Promise<void> {
		const before = controller.view;
		if (before.archiving || before.submissionInProgress || ['starting', 'stopping', 'submission_pending'].includes(before.state)) {
			ui.info('Open Show Assessment Status to check the current assessment and its next action.'); return;
		}
		if (before.state === 'active') { showActive(before); return; }
		if (before.captureRecovery === 'submit' || before.captureRecovery === 'blocked') {
			ui.info('Open Show Assessment Status to check the current assessment and its next action.'); return;
		}
		if (ui.prepareWorkspace && !await ui.prepareWorkspace()) { return; }
		if ((!controller.hasUnfinishedConnection || controller.canReconnect) && !await pair('Set Up Assessment')) { return; }
		await start(true);
		const after = controller.view;
		if (after.state === 'active') { showActive(after); }
	}

	return { pair: () => run(() => pair('Pair Assessment')), start: () => run(async () => {
		await start();
		const view = controller.view;
		if (view.state === 'active') { showActive(view); }
	}), setup: () => run(setup) };
}

export function formatAssessmentStatus(view: AssessmentView): string {
	const backendStatus = view.mode === 'mock' ? 'LOCAL MOCK ONLY — no Rails backend connected.'
		: view.mode === 'rails' ? view.state === 'unpaired' ? 'Rails assessment API configured. Use Set Up Assessment to connect.'
			: view.state === 'submitted' ? 'Rails assessment connected. Server submission confirmed.'
				: 'Rails assessment connected. Submission requires durable evidence reconciliation and a verified server receipt.'
			: 'Configure assessment.apiOrigin in user settings and reload to pair with Rails.';
	const lines = [formatAssessmentStatusBar(view), backendStatus];
	if (view.captureRecovery === 'submit' || view.state === 'submission_pending' && view.deadline && view.serverTime && Date.parse(view.serverTime) >= Date.parse(view.deadline)) {
		lines.push('Capture deadline reached. Open Assessment Status to submit previously approved evidence.');
	}
	if (view.captureRecovery === 'resume') { lines.push('Recording paused. Open Assessment Status and choose Resume Recording. Your deadline stays the same.'); }
	if (view.state === 'recovery' && !view.captureRecovery) { lines.push('Recovery required. Open Assessment Status for the next step.'); }
	if (view.archivedCount) {
		lines.push(`Archived assessments retained locally: ${view.archivedCount}. Archiving does not submit an assessment.`);
		if (view.archivedUnconfirmedCount) { lines.push(`Archived assessment (submission unconfirmed): ${view.archivedUnconfirmedCount}.`); }
		if (view.state === 'unpaired' && !view.archiving) { lines.push('Ready to pair a new assessment. Archived evidence remains isolated.'); }
	}
	const previous = describeArchivedSubmission(view);
	if (previous) { lines.push(`${previous.label}. ${previous.detail}`); }
	if (view.lastStart) { lines.push('Last start attempt: ' + describeAssessmentStart(view.lastStart)); }
	if (view.lastSubmission) { lines.push(`Last submission attempt: ${view.lastSubmission.status}; step: ${view.lastSubmission.step}${view.lastSubmission.reason ? '; code: ' + view.lastSubmission.reason : ''}.`); }
	if (view.uploadStatus) { lines.push(`Assessment delivery: ${view.uploadStatus}`); }
	if (view.reason) { lines.push(`Status code: ${view.reason}`); }
	if (view.deadline) { lines.push(`Server deadline: ${view.deadline}`, `Last server time: ${view.serverTime}`, 'Timing is the last server snapshot; offline time is unverified.'); }
	if (view.pendingEvents !== undefined) { lines.push(`Pending assessment events: ${view.pendingEvents}`); }
	lines.push(`Assessment upload consent: ${view.uploadConsent ? 'granted for this run' : 'required'}`);
	if (view.submissionInProgress || ['stopping', 'submission_pending', 'submitted'].includes(view.state) || view.lastSubmission?.status === 'failed') { lines.push(describeSubmission(view).message); }
	return lines.join('\n');
}

interface AssessmentStatusSources {
	recordingId(): string | undefined;
	capture(): AiCaptureHealthView | undefined;
	canConnect(): boolean;
	onChange: vscode.Event<void>;
	renderStatus(view: AssessmentView): void;
	trackerVersion: unknown;
}

export function registerAssessmentCommands(controller: AssessmentController, mockEnabled: boolean, sources: AssessmentStatusSources,
	beforeSubmit: () => Promise<void> = async () => {}, offerAiChat?: (message: string) => void): vscode.Disposable[] {
	const showStatus = 'Show Assessment Status';
	const warnWithStatus = (message: string) => {
		void vscode.window.showWarningMessage(message, showStatus).then(selected => {
			if (selected === showStatus) { void vscode.commands.executeCommand(ASSESSMENT_STATUS_COMMAND); }
		});
	};
	const setup = createAssessmentSetupCommands(controller, mockEnabled, {
		readCode: options => vscode.window.showInputBox(options),
		prepareWorkspace: async () => {
			if ((vscode.workspace.workspaceFolders?.length ?? 0) < 2) { return true; }
			await openAssessmentFolder();
			return false;
		},
		configureServer: async () => {
			const value = await vscode.window.showInputBox({
				title: 'Set the assessment server',
				prompt: 'Paste the HTTPS server address from your verified assessment page. Enter saves it in User settings.',
				ignoreFocusOut: true,
				validateInput: address => assessmentServerAddress(address) ? undefined : 'Enter only the HTTPS server address from your assessment page.'
			});
			const address = value === undefined ? undefined : assessmentServerAddress(value);
			if (!address || controller.hasUnfinishedConnection) { return; }
			try {
				await vscode.workspace.getConfiguration('ai-developer-tracker.assessment').update('apiOrigin', address, vscode.ConfigurationTarget.Global);
			} catch {
				warnWithStatus('Could not save the assessment server. Check your User settings and try again.');
			}
		},
		confirmMock: async () => (await vscode.window.showWarningMessage('Pair a local mock assessment?', { modal: true,
			detail: 'This is a development simulation, not a real interview. No Rails service or event uploader is connected. Do not enter a real invitation or pairing code. Restarting VS Code loses the mock server; recovery fails closed. Use DEMO-ASSESSMENT as the dummy pairing code.' }, 'Use Local Mock')) === 'Use Local Mock',
		info: message => { void vscode.window.showInformationMessage(message); },
		offerAiChat,
		warn: warnWithStatus,
		recoverStart: async ({ message, action }) => {
			const selected = await vscode.window.showWarningMessage(message, ...new Set([action, showStatus]));
			if (selected === OPEN_ASSESSMENT_FOLDER) { await openAssessmentFolder(); }
			if (selected === showStatus) { await vscode.commands.executeCommand(ASSESSMENT_STATUS_COMMAND); }
			return selected === 'Retry Connection';
		}
	});
	const submit = createSubmissionCommand(controller, beforeSubmit, {
		withProgress: async task => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
			title: 'Assessment: Stop & Submit', cancellable: false }, progress => task(message => progress.report({ message }))),
		warn: async (message, actions) => vscode.window.showWarningMessage(message, ...actions),
		info: async message => { await vscode.window.showInformationMessage(message); },
		showStatus: async () => { await vscode.commands.executeCommand(ASSESSMENT_STATUS_COMMAND); }
	});
	const taskBrief = createAssessmentTaskBriefView(controller);
	const currentStatus = () => ({ view: controller.view, recordingId: sources.recordingId(), capture: sources.capture(), canViewTaskBrief: controller.canViewTaskBrief,
		canConnect: sources.canConnect(), hasConnection: controller.hasUnfinishedConnection, canReconnect: controller.canReconnect });
	let confirmingSubmission = false;
	const confirmSubmission = async (action: 'submit' | 'submitEvidence', showResult = false) => {
		if (confirmingSubmission || !describeAssessmentOverview(currentStatus()).actions.includes(action)) { return; }
		const id = controller.associatedRecordingSessionIds.at(-1);
		const label = assessmentStatusActions[action];
		confirmingSubmission = true;
		try {
			const confirmed = await vscode.window.showWarningMessage(action === 'submit' ? 'Stop recording and submit this assessment?' : 'Submit evidence for this assessment?', {
				modal: true, detail: 'This ends capture for the assessment and starts submission of approved evidence.'
			}, label) === label;
			if (confirmed && id && id === controller.associatedRecordingSessionIds.at(-1) && describeAssessmentOverview(currentStatus()).actions.includes(action)) {
				await submit(showResult);
			}
		} finally { confirmingSubmission = false; }
	};
	const statusPanel = createAssessmentStatusPanel(currentStatus, () => controller.showStatus(), async action => {
		if (action === 'setup' || action === 'pairNew' || action === 'reconnect' || action === 'resume') { await setup.setup(); return; }
		if (action === 'connect') { await vscode.commands.executeCommand(CONNECT_AI_CHAT_COMMAND); return; }
		if (action === 'taskBrief') { await taskBrief.show(); return; }
		if (action === 'retry') { await submit(false); return; }
		await confirmSubmission(action);
	}, { appName: vscode.env.appName, trackerVersion: sources.trackerVersion });
	let lastDeadlineLabel: string | undefined;
	let lastClockCheck: number | undefined;
	let checkingClock = false;
	let canSubmitWithShortcut: boolean | undefined;
	let remindedAssessment: string | undefined;
	const updateDeadline = (view: AssessmentView, viewChanged = false) => {
		const deadline = describeAssessmentDeadline(view);
		if (viewChanged || deadline?.label !== lastDeadlineLabel) {
			lastDeadlineLabel = deadline?.label;
			sources.renderStatus(view);
			statusPanel.update();
		}
		const recording = view.state === 'active' && !!sources.recordingId();
		const canSubmit = recording && !view.archiving && !view.submissionRequested && !view.submissionInProgress;
		if (canSubmitWithShortcut !== canSubmit) {
			canSubmitWithShortcut = canSubmit;
			void vscode.commands.executeCommand('setContext', 'aiDeveloperTracker.assessmentCanSubmit', canSubmit);
		}
		if (!deadline?.needsServerTime) { lastClockCheck = undefined; }
		else if (!checkingClock && (lastClockCheck === undefined || performance.now() - lastClockCheck >= 15_000)) {
			lastClockCheck = performance.now(); checkingClock = true;
			void controller.checkDeadlineClock().catch(() => {}).finally(() => { checkingClock = false; });
		}
		if (canSubmit && deadline?.nearDeadline && vscode.window.state.focused) {
			const assessmentId = controller.associatedRecordingSessionIds[0];
			if (assessmentId && remindedAssessment !== assessmentId) {
				remindedAssessment = assessmentId;
				const action = 'Show Assessment Status';
				const subject = view.mode === 'mock' ? 'Your mock assessment' : 'Your assessment';
				void vscode.window.showInformationMessage(`${subject} has about 5 minutes or less remaining. Save your work and prepare to submit.`, action).then(selected => {
					if (selected === action) { void vscode.commands.executeCommand(ASSESSMENT_STATUS_COMMAND); }
				});
			}
		}
	};
	updateDeadline(controller.view, true);
	const deadlineTick = setInterval(() => updateDeadline(controller.view), 1000);
	deadlineTick.unref?.();
	return [
		statusPanel, taskBrief, controller.observeView(view => updateDeadline(view, true)), sources.onChange(statusPanel.update),
		{ dispose: () => clearInterval(deadlineTick) },
		vscode.window.onDidChangeWindowState(state => { if (state.focused) { updateDeadline(controller.view); } }),
		vscode.commands.registerCommand(ARCHIVE_ASSESSMENT_COMMAND, async () => {
			let accepted = false;
			await controller.archive(async summary => { accepted = (await vscode.window.showWarningMessage('Archive this assessment connection?', { modal: true,
				detail: `${summary.submissionConfirmed ? 'A server submission receipt was previously verified.' : 'Submission is UNCONFIRMED. This does not submit or finalize the assessment.'}\n\nStops and drains associated capture and disables delivery. Retains the complete connection, encrypted evidence, recording metadata, manifests, request IDs, receipts and SecretStorage credential locally. The server may still consider the assessment active; archiving does not revoke credentials, close server windows or prove deletion. Archived evidence cannot upload or move to a new assessment. There is no restore/purge command in this release. Only after durable archival succeeds can you pair another assessment.` }, 'Archive Connection')) === 'Archive Connection'; return accepted; });
			if (accepted && controller.view.state === 'unpaired' && controller.view.archivedCount) { void vscode.window.showInformationMessage('Assessment connection archived locally. Submission is not implied. Ready to pair a new assessment; old evidence and credentials were retained.'); }
			else if (accepted) { void vscode.window.showWarningMessage('Archive could not be confirmed. The connection remains blocked for recovery; evidence and credentials were preserved. Check Assessment Status, resolve local storage or active operations, and retry or reload.'); }
		}),
		vscode.commands.registerCommand(SET_UP_ASSESSMENT_COMMAND, setup.setup),
		vscode.commands.registerCommand(PAIR_ASSESSMENT_COMMAND, setup.pair),
		vscode.commands.registerCommand(ENABLE_ASSESSMENT_UPLOADS_COMMAND, () => controller.enableUploads()),
		vscode.commands.registerCommand(REVOKE_ASSESSMENT_CREDENTIAL_COMMAND, async () => {
			if (await vscode.window.showWarningMessage('Revoke this assessment extension credential?', { modal: true,
				detail: 'Stops local assessment recording and uploads, revokes evidence consent and the current Rails credential. Pending evidence stays encrypted and unacknowledged. This does not submit or finalize the assessment.' }, 'Revoke Credential') === 'Revoke Credential') { await controller.revokeCredential(); }
		}),
		vscode.commands.registerCommand(START_ASSESSMENT_COMMAND, setup.start),
		vscode.commands.registerCommand(SUBMIT_ASSESSMENT_COMMAND, () => submit()),
		vscode.commands.registerCommand(CONFIRM_ASSESSMENT_SUBMISSION_COMMAND, () => confirmSubmission('submit', true)),
		vscode.commands.registerCommand(VIEW_ASSESSMENT_TASK_BRIEF_COMMAND, taskBrief.show),
		vscode.commands.registerCommand(ASSESSMENT_STATUS_COMMAND, async () => {
			await statusPanel.show(); return controller.view;
		})
	];
}
