import type { AssessmentView } from './assessmentController';

const minute = 60_000;

export function describeAssessmentDeadline(view: AssessmentView): { label: string; nearDeadline?: boolean; needsServerTime?: boolean } | undefined {
	if (!view.deadline || view.archiving || view.submissionRequested || view.submissionInProgress
		|| view.state !== 'active' && !['resume', 'submit'].includes(view.captureRecovery ?? '')) { return; }
	const remaining = view.remainingMsEstimate;
	if (view.captureRecovery === 'submit' || view.serverState === 'expired' || remaining === 0) {
		return { label: 'Deadline reached' };
	}
	if (remaining === undefined) { return { label: 'Waiting for verified server time', needsServerTime: true }; }
	const nearDeadline = remaining <= 5 * minute;
	if (remaining < minute) { return { label: 'Less than 1 min left', nearDeadline }; }
	const minutesLeft = Math.ceil(remaining / minute);
	if (minutesLeft < 60) { return { label: `About ${minutesLeft} min left`, nearDeadline }; }
	const hours = Math.floor(minutesLeft / 60);
	const minutes = minutesLeft % 60;
	return { label: `About ${hours} h${minutes ? ` ${minutes} min` : ''} left` };
}
