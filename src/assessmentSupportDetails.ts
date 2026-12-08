import { ASSESSMENT_FAILURES } from './assessmentApiClient';
import { ASSESSMENT_SUBMISSION_STEPS, type AssessmentView } from './assessmentController';
import { ASSESSMENT_START_STEPS } from './assessmentStartDiagnostics';
import { isCopilotHost } from './copilotDiscovery';
import { isCursorEnvironment } from './cursorDiscovery';

export interface AssessmentSupportEnvironment {
	appName: string;
	trackerVersion: unknown;
}

/** Project fixed diagnostics only. Never use a transport message, connection, or evidence record. */
export function assessmentSupportDetails(view: AssessmentView, env: AssessmentSupportEnvironment): string | undefined {
	if (view.archiving || view.submissionInProgress || ['active', 'starting', 'stopping', 'submitted'].includes(view.state)) { return; }
	const start = view.lastStart;
	const submit = view.lastSubmission;
	let step: string;
	let reason: string | undefined;
	if (view.submissionRequested || view.state === 'submission_pending' || submit?.status === 'failed' || submit?.status === 'pending') {
		step = ASSESSMENT_SUBMISSION_STEPS.find(value => value === submit?.step) ?? 'submit_assessment';
		reason = ASSESSMENT_FAILURES.find(value => value === (submit?.reason ?? view.reason));
	} else if (start?.status === 'failed' && start.step !== 'recording_consent_declined' && start.step !== 'request_cancelled') {
		step = ASSESSMENT_START_STEPS.find(value => value === start.step) ?? 'start_assessment';
		reason = ASSESSMENT_FAILURES.find(value => value === (start.reason ?? view.reason));
	} else if (view.state === 'error' || view.state === 'recovery') {
		step = view.state === 'error' ? 'pair_assessment' : 'check_assessment_status';
		reason = ASSESSMENT_FAILURES.find(value => value === view.reason);
	} else if (!view.mode && view.state === 'unpaired') {
		step = 'configure_assessment_server';
		reason = 'configuration_required';
	} else { return; }

	const editor = isCursorEnvironment(env.appName) ? 'Cursor' : isCopilotHost(env.appName) ? 'VS Code' : 'Unknown';
	const version = typeof env.trackerVersion === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(env.trackerVersion)
		? env.trackerVersion : 'Unknown';
	return ['Assessment support details', 'Surface: Editor', `Editor: ${editor}`, `Tracker version: ${version}`,
		...(view.mode === 'mock' ? ['Mode: Local mock'] : []), `Step: ${step}`, `Reason: ${reason ?? 'unknown'}`].join('\n');
}

export async function copyAssessmentSupportPreview(preview: unknown, current: string | undefined,
	write: (text: string) => Thenable<void>): Promise<string> {
	if (!current || preview !== current) { return 'Support details changed. Review the current preview and try again.'; }
	try {
		await write(current);
		return 'Support details copied.';
	} catch {
		return 'Clipboard unavailable. Select and copy the preview manually.';
	}
}
