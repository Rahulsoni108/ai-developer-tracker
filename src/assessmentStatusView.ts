import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { AiCaptureHealthView } from './assessmentAiCaptureHealth';
import { assessmentChatAction, CONNECT_AI_CHAT_ACTION } from './assessmentAiSetup';
import type { AssessmentView } from './assessmentController';
import { DISCLOSURE_SOURCE_LABELS } from './assessmentDisclosure';
import { describeAssessmentStart } from './assessmentStartDiagnostics';
import { describeArchivedSubmission, describeSubmission } from './assessmentSubmissionProgress';
import { describeAssessmentDeadline } from './assessmentDeadline';
import { assessmentSupportDetails, copyAssessmentSupportPreview, type AssessmentSupportEnvironment } from './assessmentSupportDetails';

export const PAIRING_CODE_EXPIRED_MESSAGE = 'This pairing code has expired. Generate a new code on your verified assessment page and try again.';

export const assessmentStatusActions = {
	setup: 'Continue Setup', pairNew: 'Pair New Assessment', reconnect: 'Reconnect Assessment', resume: 'Resume Recording', connect: CONNECT_AI_CHAT_ACTION,
	taskBrief: 'View Task Brief', submit: 'Stop & Submit', submitEvidence: 'Submit Evidence', retry: 'Retry Submission'
} as const;
export type AssessmentStatusAction = keyof typeof assessmentStatusActions;
type StatusDetail = { label: string; detail?: string };
interface CurrentAssessment {
	view: AssessmentView;
	recordingId?: string;
	capture?: AiCaptureHealthView;
	canConnect: boolean;
	hasConnection: boolean;
	canReconnect?: boolean;
	canViewTaskBrief?: boolean;
}

const readerLabels: Record<AiCaptureHealthView['readers'][number]['state'], string> = {
	ready: 'ready', initializing: 'connecting', interrupted: 'interrupted'
};
function captureStatus(capture: AiCaptureHealthView | undefined, recording: boolean): StatusDetail {
	if (!capture || capture.state === 'not_connected' || capture.state === 'stopped' && !capture.readers.length && !capture.prompts && !capture.responses) {
		return { label: 'No AI chat connected', detail: 'AI chat capture is optional.' };
	}
	const labels: Record<Exclude<AiCaptureHealthView['state'], 'not_connected'>, string> = {
		ready: 'Ready', initializing: 'Connecting', interrupted: 'Interrupted', stopped: 'Stopped'
	};
	const prompts = `${capture.prompts} ${capture.prompts === 1 ? 'prompt' : 'prompts'}`;
	const replies = `${capture.responses} ${capture.responses === 1 ? 'reply' : 'replies'}`;
	const counts = `${capture.countsLimited ? 'At least ' : ''}${prompts} and ${replies} saved locally in this editor session.`;
	const providers = recording ? capture.readers.map(reader => `${DISCLOSURE_SOURCE_LABELS[reader.provider]} (${readerLabels[reader.state]})`).join(', ') : '';
	const waiting = capture.state === 'ready' && !capture.prompts && !capture.responses ? ' Waiting for the first captured message.' : '';
	return { label: recording ? labels[capture.state] : 'Stopped', detail: [providers, counts + waiting].filter(Boolean).join('\n') };
}

const deliveryLabels: Record<string, string> = {
	waiting: 'Waiting to upload', empty: 'No batch waiting at last check', delivered: 'Evidence batches acknowledged',
	retry: 'Uploads waiting to retry. Check your connection.', cancelled: 'Upload attempt interrupted',
	authentication: 'Uploads paused. Assessment sign-in needs attention.', configuration: 'Uploads paused. Check your organizer’s setup.',
	protocol: 'Uploads paused. Contact your assessment organizer.', privacy: 'Uploads paused. Check upload permission.',
	storage: 'Uploads paused. Check local storage.'
};

function deadlineStatus(view: AssessmentView): StatusDetail {
	if (!view.deadline) { return { label: 'Available after the assessment starts' }; }
	const deadline = new Date(view.deadline).toLocaleString(undefined, {
		year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short'
	});
	return { label: deadline, detail: view.mode === 'mock' ? 'Simulated deadline.' : 'From the last verified server status.' };
}

function statusActions({ view, recordingId, canConnect, hasConnection, canReconnect, canViewTaskBrief }: CurrentAssessment, awaitingSubmission: boolean, canRetry: boolean): AssessmentStatusAction[] {
	if (view.archiving || view.submissionInProgress || view.state === 'starting' || view.state === 'submitted') { return []; }
	if (awaitingSubmission) { return canRetry ? ['retry'] : []; }
	if (recordingId) {
		const actions: AssessmentStatusAction[] = canConnect && view.mode === 'rails' ? ['connect'] : [];
		if (canViewTaskBrief) { actions.push('taskBrief'); }
		return [...actions, 'submit'];
	}
	if (canReconnect) { return ['reconnect']; }
	if (view.captureRecovery === 'resume') { return ['resume', 'submitEvidence']; }
	if (view.captureRecovery === 'submit') { return ['submitEvidence']; }
	if (view.captureRecovery === 'blocked') { return []; }
	if (view.state === 'unpaired' && view.mode && view.archivedCount) { return ['pairNew']; }
	const recoverableSetup = view.state === 'recovery' && hasConnection
		&& !['authentication', 'protocol', 'storage', 'session_ended'].includes(view.reason ?? '');
	return view.state === 'paired' || (view.state === 'unpaired' && view.mode) || recoverableSetup ? ['setup'] : [];
}

function submissionStatus(view: AssessmentView, awaitingSubmission: boolean, submission: ReturnType<typeof describeSubmission>): StatusDetail {
	if (view.archiving) { return { label: 'Archiving locally' }; }
	if (submission.state === 'submitted') {
		return { label: submission.label, detail: view.mode === 'mock' ? 'Local simulation.' : 'Server receipt verified.' };
	}
	if (view.submissionInProgress) {
		return { label: submission.state === 'working' ? submission.label : 'Finishing submission', detail: 'Keep your editor open.' };
	}
	return awaitingSubmission ? { label: 'Needs attention', detail: submission.message } : { label: 'Not started' };
}

export function describeAssessmentOverview(current: CurrentAssessment) {
	const { view, recordingId, capture, hasConnection } = current;
	const recording = !!recordingId;
	const submission = describeSubmission(view);
	const awaitingSubmission = hasConnection && submission.state === 'recovery';
	const recordingLabel = recording ? 'Recording' : view.state === 'starting' ? 'Starting'
		: view.captureRecovery === 'resume' ? 'Paused' : view.deadline || awaitingSubmission || view.state === 'submitted' ? 'Stopped' : 'Not started';
	const pending = hasConnection && view.pendingEvents !== undefined ? `${view.pendingEvents} evidence events pending at last check.` : '';
	const delivery = hasConnection && view.mode === 'rails' ? deliveryLabels[view.uploadStatus ?? ''] : '';
	const archivedSubmission = describeArchivedSubmission(view);
	const showingCurrent = hasConnection || view.state === 'submitted' || view.archiving || view.submissionInProgress;
	const submissionDetail = showingCurrent ? submissionStatus(view, awaitingSubmission, submission)
		: archivedSubmission ?? (view.archivedUnconfirmedCount ? { label: 'Archived locally', detail: 'Submission unconfirmed.' }
			: submissionStatus(view, awaitingSubmission, submission));
	const notice = view.mode === 'mock' ? 'Local mock assessment. No evidence is uploaded.'
		: !view.mode ? 'Configure a trusted HTTPS assessment.apiOrigin in user settings and reload to pair.' : '';
	const recovery = !view.submissionInProgress && !awaitingSubmission && ['recovery', 'error'].includes(view.state);
	const captureNotice = view.captureRecovery === 'resume'
		? (view.reason === 'unavailable' ? 'Connection interrupted. ' : '')
			+ 'Recording is paused. Resume Recording checks the connection and opens a fresh recording window after approval. Your deadline stays the same.'
		: view.captureRecovery === 'submit' ? 'The capture deadline has passed. Submit Evidence sends the previously approved evidence for this assessment.'
			: view.captureRecovery === 'blocked' ? 'Recording is stopped. Contact your assessment organizer to check your access and permissions.' : '';
	const problem = view.reason === 'pairing_code_expired' ? PAIRING_CODE_EXPIRED_MESSAGE
		: current.canReconnect ? 'This pairing is no longer accepted. Generate a fresh code on the verified page for this assessment, then reconnect.'
		: !awaitingSubmission && view.lastStart?.status === 'failed' && (!captureNotice || view.captureRecovery === 'resume')
			? [captureNotice, describeAssessmentStart(view.lastStart)].filter(Boolean).join('\n')
		: captureNotice || (recovery ? view.reason === 'unavailable' ? 'Could not reach the assessment server. Check your connection and open Assessment Status again.'
			: 'Assessment setup needs attention. Contact your assessment organizer if you cannot continue.' : '');
	const archive = view.archivedCount ? `${view.archivedCount} archived locally (${view.archivedUnconfirmedCount ?? 0} with unconfirmed submission).` : '';
	return {
		notice: [notice, problem, archive].filter(Boolean).join('\n'), actions: statusActions(current, awaitingSubmission, submission.canRetry),
		connectLabel: assessmentChatAction(capture?.connectedSessions ?? 0),
		deadline: deadlineStatus(view), remaining: describeAssessmentDeadline(view), recording: { label: recordingLabel }, ai: captureStatus(capture, recording),
		submission: { label: submissionDetail.label, detail: [submissionDetail.detail, delivery, pending].filter(Boolean).join('\n') },
		previousSubmission: showingCurrent ? archivedSubmission : undefined
	};
}

/** Keep status opening observational while local assessment capture is active. */
export function canRefreshAssessmentOverview({ view, recordingId, hasConnection }: CurrentAssessment): boolean {
	return hasConnection && !recordingId && !view.archiving && !view.submissionInProgress && !['starting', 'active', 'submitted'].includes(view.state);
}

export function createAssessmentStatusPanel(getCurrent: () => CurrentAssessment, refresh: () => Promise<void>,
	runAction: (action: AssessmentStatusAction) => Promise<void>, supportEnvironment: AssessmentSupportEnvironment) {
	let panel: vscode.WebviewPanel | undefined;
	let ready = false;
	let refreshing = false;
	let running = false;
	function update(): void {
		if (panel && ready && panel.visible) {
			const current = getCurrent();
			void panel.webview.postMessage({ ...describeAssessmentOverview(current),
				supportPreview: assessmentSupportDetails(current.view, supportEnvironment), refreshing, running }).then(undefined, () => {});
		}
	}
	async function show(): Promise<void> {
		if (panel) { panel.reveal(); update(); }
		else {
			const opened = vscode.window.createWebviewPanel('aiDeveloperTrackerAssessmentStatus', 'Assessment Status', vscode.ViewColumn.Active,
				{ enableScripts: true, localResourceRoots: [] });
			panel = opened;
			opened.onDidDispose(() => { panel = undefined; ready = false; });
			opened.onDidChangeViewState(() => update());
			opened.webview.onDidReceiveMessage(async (message: unknown) => {
				if (message === 'ready') { ready = true; update(); return; }
				if (message && typeof message === 'object' && 'action' in message && message.action === 'copySupportDetails' && 'preview' in message) {
					if (opened !== panel || !opened.visible) { return; }
					const current = assessmentSupportDetails(getCurrent().view, supportEnvironment);
					const supportFeedback = await copyAssessmentSupportPreview(message.preview, current, text => vscode.env.clipboard.writeText(text));
					void opened.webview.postMessage({ supportFeedback }).then(undefined, () => {});
					return;
				}
				if (refreshing || running || typeof message !== 'string') { return; }
				const action = describeAssessmentOverview(getCurrent()).actions.find(value => value === message);
				if (!action) { return; }
				running = true; update();
				try { await runAction(action); }
				catch { void vscode.window.showWarningMessage('The assessment action could not finish. Check the current status and try again.'); }
				finally { running = false; update(); }
			});
			opened.webview.html = statusHtml();
		}
		if (!refreshing && !running && canRefreshAssessmentOverview(getCurrent())) {
			refreshing = true; update();
			try { await refresh(); } finally { refreshing = false; update(); }
		}
	}
	return { update, show, dispose: () => panel?.dispose() };
}

function statusHtml(): string {
	const nonce = randomUUID();
	const fields = { deadline: 'Official deadline', remaining: 'Time remaining', recording: 'Recording', ai: 'AI chat capture', submission: 'Submission', previousSubmission: 'Previous assessment' };
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<title>Assessment Status</title>
<style nonce="${nonce}">
	body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
	main { max-width: 40rem; margin: 2rem auto; padding: 0 1rem; }
	h1 { font-size: 1.5em; }
	dl > div { display: grid; grid-template-columns: minmax(8.5rem, 1fr) 3fr; gap: 1rem; padding: 0.9rem 0; border-bottom: 1px solid var(--vscode-panel-border); }
	dl > div[hidden] { display: none; }
	dt { color: var(--vscode-descriptionForeground); }
	dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
	.detail { color: var(--vscode-descriptionForeground); white-space: pre-line; }
	dd p { margin: 0.35rem 0 0; }
	#actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 1rem; }
	button { font: inherit; padding: 0.45em 0.9em; border: 1px solid var(--vscode-contrastBorder, transparent); border-radius: 2px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
	button:hover { background: var(--vscode-button-hoverBackground); }
	button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
	button:disabled { opacity: 0.6; cursor: default; }
	#submit, #taskBrief { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
	#submit:hover, #taskBrief:hover { background: var(--vscode-button-secondaryHoverBackground); }
	#resume:not([hidden]) ~ #submitEvidence { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
	#resume:not([hidden]) ~ #submitEvidence:hover { background: var(--vscode-button-secondaryHoverBackground); }
	#support { margin-top: 1rem; border: 1px solid var(--vscode-panel-border); padding: 0.75rem; }
	#support summary { cursor: pointer; font-weight: bold; }
	#support-preview { white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--vscode-editor-font-family); }
	#support-feedback { min-height: 1em; }
	@media (max-width: 380px) { dl > div { grid-template-columns: 1fr; gap: 0.35rem; } }
</style>
</head>
<body><main>
<h1>Assessment Status</h1>
<p id="notice" class="detail" hidden></p>
<dl>${Object.entries(fields).map(([id, title]) => `
	<div id="${id}-row"${id === 'previousSubmission' || id === 'remaining' ? ' hidden' : ''}><dt>${title}</dt><dd${id === 'submission' ? ' aria-live="polite"' : ''}><strong id="${id}-label"></strong><p id="${id}-detail" class="detail" hidden></p></dd></div>`).join('')}
</dl>
<div id="actions">${Object.entries(assessmentStatusActions).map(([id, label]) => `<button type="button" id="${id}" hidden>${label}</button>`).join('')}</div>
<p id="submit-shortcut" class="detail" hidden>Default submit shortcut <kbd>${process.platform === 'darwin' ? '⌘K' : 'Ctrl+K'}</kbd>, then <kbd>${process.platform === 'darwin' ? '⌘⇧S' : 'Ctrl+Shift+S'}</kbd>.</p>
<details id="support" hidden>
	<summary>Review support details</summary>
	<p class="detail">Review this summary before sharing it with your assessment organizer.</p>
	<pre id="support-preview"></pre>
	<button type="button" id="copy-support">Copy Support Details</button>
	<p id="support-feedback" role="status" class="detail"></p>
</details>
<p id="refreshing" role="status">Loading assessment status…</p>
</main>
<script nonce="${nonce}">
	const channel = acquireVsCodeApi();
	const fields = ${JSON.stringify(Object.keys(fields))};
	const actions = ${JSON.stringify(Object.keys(assessmentStatusActions))};
	const support = document.getElementById('support');
	const supportPreview = document.getElementById('support-preview');
	const supportFeedback = document.getElementById('support-feedback');
	const copySupport = document.getElementById('copy-support');
	function setText(id, value) {
		const element = document.getElementById(id);
		if (element.textContent !== value) element.textContent = value;
		element.hidden = !value;
	}
	for (const id of actions) document.getElementById(id).addEventListener('click', () => channel.postMessage(id));
	copySupport.addEventListener('click', () => {
		if (!support.hidden && support.open) channel.postMessage({ action: 'copySupportDetails', preview: supportPreview.textContent });
	});
	window.addEventListener('message', ({ data }) => {
		if (typeof data.supportFeedback === 'string') {
			supportFeedback.textContent = data.supportFeedback;
			return;
		}
		for (const id of fields) {
			const field = data[id];
			document.getElementById(id + '-row').hidden = !field;
			setText(id + '-label', field?.label || '');
			setText(id + '-detail', field?.detail || '');
		}
		setText('notice', data.notice);
		setText('refreshing', data.refreshing ? 'Checking server status…' : '');
		const preview = data.supportPreview || '';
		if (supportPreview.textContent !== preview) {
			supportPreview.textContent = preview;
			supportFeedback.textContent = '';
		}
		support.hidden = !preview;
		if (support.hidden) support.open = false;
		copySupport.disabled = data.refreshing || data.running;
		document.getElementById('submit-shortcut').hidden = !data.actions.includes('submit');
		document.getElementById('connect').textContent = data.connectLabel;
		for (const id of actions) {
			const button = document.getElementById(id);
			button.hidden = !data.actions.includes(id);
			button.disabled = data.refreshing || data.running;
		}
	});
	channel.postMessage('ready');
</script>
</body></html>`;
}
