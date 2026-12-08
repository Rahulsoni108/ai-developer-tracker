import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { AssessmentApiError, type AssessmentFailure } from './assessmentApiClient';
import type { WorkspaceFolder } from 'vscode';
import type { FileTracker } from './fileTracker';

/** Fixed codes only. No IDs, tokens, folder names, paths, responses or evidence. */
export const ASSESSMENT_START_STEPS = ['workflow_preflight', 'requested', 'manual_recording_active', 'recording_start_pending', 'credential_check', 'server_status', 'recording_consent',
	'recording_consent_declined', 'request_cancelled', 'maintenance_active', 'storage_unavailable', 'workspace_required',
	'workspace_storage_overlap', 'workspace_approval', 'workspace_approved', 'workspace_changed', 'workspace_unavailable', 'workspace_selection_required',
	'workspace_not_approved', 'local_storage', 'diff_baseline', 'assessment_authorization', 'upload_consent',
	'binding_write', 'rails_start', 'binding_validation', 'evidence_consent', 'recording_activation', 'assessment_active'] as const;
export type AssessmentStartStep = (typeof ASSESSMENT_START_STEPS)[number];
export interface AssessmentStartDiagnostic { step: AssessmentStartStep; status: 'running' | 'failed' | 'active'; reason?: AssessmentFailure }
export class AssessmentStartBlocked extends AssessmentApiError {
	constructor(readonly step: AssessmentStartStep, reason: AssessmentFailure = 'consent_required') { super(reason); }
}

export async function checkAssessmentWorkspace(folders: readonly WorkspaceFolder[] | undefined,
	checkStorage: (folders: readonly WorkspaceFolder[]) => Promise<void>): Promise<readonly WorkspaceFolder[]> {
	if (!folders?.length) { throw new AssessmentStartBlocked('workspace_required'); }
	if (folders.length > 1) { throw new AssessmentStartBlocked('workspace_selection_required'); }
	const [folder] = folders;
	if (folder.uri.scheme !== 'file') { throw new AssessmentStartBlocked('workspace_required'); }
	try {
		if (!(await stat(folder.uri.fsPath)).isDirectory()) { throw new Error('Expected a workspace directory'); }
		await access(folder.uri.fsPath, constants.R_OK);
	} catch { throw new AssessmentStartBlocked('workspace_unavailable'); }
	try { await checkStorage(folders); }
	catch { throw new AssessmentStartBlocked('workspace_storage_overlap', 'storage'); }
	return folders;
}

export const OPEN_ASSESSMENT_FOLDER = 'Open Assessment Folder';
export const ASSESSMENT_START_APPROVAL = 'Agree & Start Assessment';
export interface AssessmentStartRecovery {
	message: string;
	action: typeof OPEN_ASSESSMENT_FOLDER | 'Retry Connection' | 'Show Assessment Status';
}

export function assessmentStartRecovery(diagnostic: AssessmentStartDiagnostic): AssessmentStartRecovery {
	switch (diagnostic.step) {
		case 'workspace_selection_required':
			return { message: 'Choose the assigned assessment folder to open it in its own window. Then run Set Up Assessment there.', action: OPEN_ASSESSMENT_FOLDER };
		case 'workspace_required':
		case 'workspace_storage_overlap':
		case 'workspace_unavailable':
		case 'workspace_not_approved':
		case 'workspace_changed':
			return { message: 'Open the readable local folder assigned for your assessment, then run Set Up Assessment again.', action: OPEN_ASSESSMENT_FOLDER };
		case 'server_status':
		case 'workflow_preflight':
			if (diagnostic.reason === 'unavailable') {
				return { message: diagnostic.step === 'server_status'
					? 'Could not reach the assessment server. Check your connection and retry.'
					: 'The assessment server could not confirm the required permissions policy. Check your connection and retry. Contact your organizer if this continues.', action: 'Retry Connection' };
			}
			break;
	}
	return { message: describeAssessmentStart(diagnostic), action: 'Show Assessment Status' };
}

/** The candidate sees local paths in the review. Diagnostic logs use only the fixed step codes. */
export function formatAssessmentStartReview(folder: WorkspaceFolder, permissionNotice: string, deadline?: string): string {
	return 'Connection verified with the assessment server.\n\nOnly this folder is approved for recording. Check that it is the assigned project.\n'
		+ folder.uri.fsPath + '\n\n'
		+ (deadline ? `The official deadline remains ${new Date(deadline).toLocaleString()}. Recording resumes from the current workspace state. Activity during the pause is excluded.\n\n`
			: 'The official timer starts after you agree and the server authorizes the start.\n\n')
		+ permissionNotice;
}

export function describeAssessmentStart(value: AssessmentStartDiagnostic): string {
	const actions: Partial<Record<AssessmentStartStep, string>> = {
		workflow_preflight: 'Check the assessment connection and ask your organizer to confirm the required permissions policy.',
		manual_recording_active: 'A separate manual recording is active. Run Stop Recording (Without Submitting), wait for local writes to drain, then run Start Assessment again. Existing evidence is retained and will not be attached to the assessment.',
		recording_start_pending: 'Another local recording is still being prepared. Finish or cancel its dialog, or run Stop Recording (Without Submitting), then retry Start Assessment. No existing recording will be adopted.',
		recording_consent_declined: 'Run Start Assessment again and approve recording only if you agree.',
		recording_consent: 'Complete the recording confirmation in this Extension Development Host.',
		request_cancelled: 'The recording request was cancelled. Check workspace changes or Stop/Disable actions, then retry.',
		maintenance_active: 'Wait for local data maintenance to finish, then retry.',
		storage_unavailable: 'Use Show Local Queue Health, resolve storage/key availability, then reload.',
		workspace_required: 'Open the approved local assessment folder in this host, then retry.',
		workspace_selection_required: 'Choose the assigned assessment folder and run Set Up Assessment in its own window.',
		workspace_storage_overlap: 'Open an assessment folder outside the extension storage directory.',
		workspace_approval: 'Workspace indexing is still running. Check this host’s workspace and its read permissions.',
		workspace_unavailable: 'Check that every assessment folder exists locally and can be read, then retry.',
		workspace_not_approved: 'Workspace selection did not complete. Retry with the current approved local folders.',
		workspace_changed: 'Workspace folders changed during confirmation. Retry to approve the current folders.',
		local_storage: 'Use Show Local Queue Health to check storage, encryption keys and maintenance.',
		diff_baseline: 'Initial file baselines must finish before upload consent and Rails start. Check workspace size, exclusions and file access.',
		upload_consent: 'Approve the separate destination upload dialog only if you agree. Recording consent alone is insufficient.',
		credential_check: 'Check this host’s paired connection and SecretStorage access. Do not erase evidence or credentials.',
		server_status: 'Check the trusted HTTPS origin, connectivity and session eligibility; the server remains authoritative.',
		binding_write: 'Check local queue and connection storage. No binding or timer may be invented locally.',
		rails_start: 'Check HTTPS connectivity and session eligibility. Retry preserves the original binding and deadline.',
		binding_validation: 'The server response must match the authorized recording and original timing. No local timer fallback is allowed.',
		evidence_consent: 'Recording requires a valid scoped Rails evidence-consent receipt. Check authorization and connectivity.',
		recording_activation: 'Recording was cancelled during preparation. Review the preceding recording prerequisite messages and retry.'
	};
	return `Assessment start: ${value.status}; prerequisite: ${value.step}${value.reason ? `; code: ${value.reason}` : ''}.`
		+ (value.status !== 'active' && actions[value.step] ? ' ' + actions[value.step] : '');
}

/** The actual post-dialog production path, shared with integration tests. Approval is
 * valid only for the original request and exactly the still-open, selected folders. */
export async function approveRecordingWorkspaces(folders: readonly WorkspaceFolder[], tracker: Pick<FileTracker, 'selectWorkspaces' | 'getApprovedFolders'>,
	current: () => boolean, getFolders: () => readonly WorkspaceFolder[] | undefined, report: (step: AssessmentStartStep) => void): Promise<boolean> {
	if (!current()) { report('request_cancelled'); return false; }
	const same = (other: readonly WorkspaceFolder[]) => other.length === folders.length
		&& folders.every(folder => other.some(candidate => candidate.uri.toString() === folder.uri.toString()));
	if (!same(getFolders() ?? [])) { report('workspace_changed'); return false; }
	report('workspace_approval');
	try { await tracker.selectWorkspaces(folders); }
	catch (error) { report('workspace_unavailable'); throw error; }
	if (!current()) { report('request_cancelled'); return false; }
	if (!same(getFolders() ?? [])) { report('workspace_changed'); return false; }
	if (!same(tracker.getApprovedFolders())) { report('workspace_not_approved'); return false; }
	report('workspace_approved'); return true;
}
