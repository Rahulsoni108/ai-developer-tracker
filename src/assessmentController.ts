import type { AssessmentWorkflowLifecycle } from './assessmentWorkflowConsent';
import type { DisclosureContext } from './assessmentDisclosureConsent';
import { AssessmentStartBlocked, type AssessmentStartDiagnostic, type AssessmentStartStep } from './assessmentStartDiagnostics';
import { assessmentArchiveKey, type AssessmentArchive, type AssessmentArchiveIndex } from './assessmentArchive';
import { receiptMatches, validSubmissionReceipt, type AssessmentFinalizationRequest, type FinalizationScope } from './assessmentFinalization';
import type { AssessmentDeliveryLifecycle } from './assessmentEventDelivery';
import type { AssessmentConsentLifecycle } from './assessmentEvidenceConsent';
import { randomUUID } from 'node:crypto';
import type { RecordingController } from './recording';
import { AssessmentApiError, type AssessmentApiClient, type AssessmentAuthentication, type AssessmentFailure, type AssessmentServerStatus, type AssessmentTaskBrief } from './assessmentApiClient';
import { validConnection, validServerStatus, type AssessmentMetadata, type AssessmentState, type AssessmentStore } from './assessmentStorage';

export interface AssessmentEvidenceStatus { totalEvents: number; pendingEvents: number; missingSessions: number }
export const ASSESSMENT_SUBMISSION_STEPS = ['stop_capture', 'save_intent', 'disable_delivery', 'flush_capture', 'authentication', 'server_status', 'close_windows', 'freeze_manifest',
	'upload_consent', 'enable_delivery', 'drain_uploads', 'reconcile_evidence', 'finalize', 'validate_receipt', 'save_receipt'] as const;
export interface AssessmentSubmissionDiagnostic {
	step: (typeof ASSESSMENT_SUBMISSION_STEPS)[number];
	status: 'running' | 'failed' | 'pending' | 'submitted';
	reason?: AssessmentFailure;
}
export interface AssessmentEvidence {
	validateStartWorkspace?(): Promise<void>;
	/** Seal already accepted batches while the current recording's approvals are available. */
	prepareStopForSubmission?(localSessionId: string): void;
	/** Stop has already happened. Drain all collectors/correlations before completing this local session. */
	flushStopped(localSessionId: string): Promise<void>;
	getStatus(localSessionIds: readonly string[]): Promise<AssessmentEvidenceStatus>;
	disableDevelopmentUploads(): Promise<void>;
	freezeFinalization?(scope: FinalizationScope, existingOnly?: boolean): Promise<AssessmentFinalizationRequest>;
}
export interface AssessmentView {
	state: AssessmentState; mode?: 'mock' | 'rails'; reason?: AssessmentFailure; serverTime?: string; deadline?: string;
	serverState?: AssessmentServerStatus['state'];
	/** Display only; measured at the last server response, never from the host's wall clock. */
	remainingMsAtLastCheck?: number; pendingEvents?: number;
	/** A live estimate from a verified server status in this process. */
	remainingMsEstimate?: number;
	uploadConsent: boolean; uploadStatus?: string;
	lastStart?: AssessmentStartDiagnostic; archiving?: boolean; archivedCount?: number; archivedUnconfirmedCount?: number;
	lastVerifiedSubmissionAt?: string;
	lastSubmission?: AssessmentSubmissionDiagnostic;
	/** Process-local work only. A retained submission intent is not a running operation. */
	submissionInProgress?: boolean;
	submissionRequested?: boolean;
	captureRecovery?: 'resume' | 'submit' | 'blocked';
}

type AssessmentClockReading = { monotonic: bigint; wall: number };
const readAssessmentClock = (): AssessmentClockReading => ({ monotonic: process.hrtime.bigint(), wall: Date.now() });
const clockDriftToleranceMs = 5000;

/** Assessment workflow only. RecordingController remains the sole recording-state owner. */
export class AssessmentController {
	private metadata?: AssessmentMetadata;
	private reconnectCandidate?: AssessmentMetadata;
	private phase: AssessmentState = 'unpaired';
	private reason?: AssessmentFailure;
	private pendingEvents?: number;
	private lastStart?: AssessmentStartDiagnostic;
	private lastSubmission?: AssessmentSubmissionDiagnostic;
	private captureInterruption?: AssessmentFailure;
	private readonly viewListeners = new Set<(view: AssessmentView) => void>();
	private consent = false;
	private initialized = false;
	private disposed = false;
	private busy?: Promise<void>;
	private request?: AbortController;
	private starting = false;
	private submitting = false;
	private captureDeadlineTimer?: ReturnType<typeof setTimeout>;
	private statusReceivedAt?: AssessmentClockReading;
	private readonly responseRequestedAt = new WeakMap<object, AssessmentClockReading>();
	private archiving = false;
	private archiveWork?: Promise<void>;
	private archiveIndex: AssessmentArchiveIndex = { archives: [] };
	private readonly archivedRecordings = new Set<string>();
	private generation = 0;
	private readonly lifecycle: { dispose(): void };
	private consentWork: Promise<void> = Promise.resolve();
	private readonly closingSessions = new Map<string, Promise<void>>();
	constructor(private readonly api: AssessmentApiClient, private readonly store: AssessmentStore,
		private readonly recording: RecordingController, private readonly evidence: AssessmentEvidence,
		private readonly confirmUpload: (hostname: string) => Promise<boolean>,
		private readonly onChange: (view: AssessmentView) => void = () => {}, private readonly requestTimeoutMs = 10000,
		private readonly evidenceConsents?: AssessmentConsentLifecycle, private readonly delivery?: AssessmentDeliveryLifecycle,
		private readonly onStartDiagnostic: (value: AssessmentStartDiagnostic) => void = () => {}, private readonly workflow?: AssessmentWorkflowLifecycle,
		private readonly onSubmissionDiagnostic: (value: AssessmentSubmissionDiagnostic) => void = () => {},
		private readonly readClock = readAssessmentClock) {
		this.lifecycle = recording.addLifecycleListener({
			preparation: 'assessment_authorization',
			prepare: async (id, current) => {
				if (!this.starting) { return; }
				const generation = this.generation; const metadata = this.metadata!;
				this.startStep('upload_consent');
				this.consent = this.workflow && this.api.mode === 'rails' ? true : await this.confirmUpload(new URL(metadata.connection.uploadEndpoint).hostname);
				if (!this.consent) { throw new AssessmentApiError('consent_required'); }
				await this.evidence.disableDevelopmentUploads();
				if (!current() || this.disposed || generation !== this.generation) { throw new AssessmentApiError('cancelled'); }
				if (metadata.localRecordingSessionIds.length >= 32) { throw new AssessmentApiError('recovery_required'); }
				this.startStep('binding_write');
				metadata.localRecordingSessionIds.push(id); await this.save('starting');
				this.startStep('rails_start');
				const status = await this.call(signal => this.workflow && this.api.mode === 'rails' ? this.workflow.start(this.auth!, id, signal)
					: this.api.startOrResume(this.auth!, { requestId: id, localRecordingSessionId: id }, signal));
				this.startStep('binding_validation'); this.accept(status);
				if (status.state !== 'active' || !status.localRecordingSessionIds.includes(id)
					|| Date.parse(status.deadline!) <= Date.parse(status.serverTime)) { throw new AssessmentApiError('session_ended'); }
				// Persist binding/deadline BEFORE RecordingController activates any collector.
				await this.save('starting');
				if (this.evidenceConsents && !(this.workflow && this.api.mode === 'rails')) { this.startStep('evidence_consent'); await this.call(signal => this.evidenceConsents!.approve(this.auth!, id, status, signal)); }
				if (!current() || this.disposed || generation !== this.generation) { throw new AssessmentApiError('cancelled'); }
				if (this.remainingCaptureMs(status) <= 0) { throw new AssessmentApiError('session_ended'); }
			},
			started: () => { this.scheduleCaptureDeadline(); }, cancelled: id => {
				if (!this.archiving && this.evidenceConsents && this.auth && this.isAssociatedSession(id)) { this.closeStoppedConsent(id); }
			},
			stopped: id => { if (this.isAssociatedSession(id) && !this.disposed && !this.archiving) {
				if (this.submitting || this.hasSubmissionIntent) { this.set('submission_pending'); }
				else { this.set('recovery', this.captureInterruption); }
				if (this.evidenceConsents && this.auth) { void this.closeStoppedConsent(id); }
			} }
		});
	}
	private auth?: AssessmentAuthentication;
	get mode(): AssessmentApiClient['mode'] { return this.api.mode; }
	get hasUnfinishedConnection(): boolean { return !!this.metadata && this.metadata.phase !== 'submitted'; }
	get canReconnect(): boolean {
		const metadata = this.metadata;
		return !!metadata && metadata === this.reconnectCandidate && metadata.phase === 'recovery'
			&& this.api.mode === 'rails' && metadata.connection.mode === 'rails' && metadata.serverStatus.state === 'paired'
			&& !metadata.localRecordingSessionIds.length && !metadata.serverStatus.localRecordingSessionIds.length
			&& !this.archiving && !this.recording.isRecording && !this.recording.isStarting;
	}
	get assessmentStartPending(): boolean { return this.starting; }
	get canViewTaskBrief(): boolean {
		const status = this.metadata?.serverStatus;
		const id = this.recording.sessionId;
		return !!(this.api.getTaskBrief && this.auth && this.metadata?.connection.mode === 'rails'
			&& !this.disposed && !this.archiving && !this.submitting && !this.hasSubmissionIntent
			&& this.phase === 'active' && id && this.isAssociatedSession(id)
			&& status?.state === 'active' && this.remainingCaptureMs(status) > 0);
	}
	async viewTaskBrief(signal: AbortSignal): Promise<AssessmentTaskBrief> {
		const metadata = this.metadata;
		const generation = this.generation;
		const recordingId = this.recording.sessionId;
		if (signal.aborted || !this.canViewTaskBrief || !this.auth || !this.api.getTaskBrief) { throw new AssessmentApiError('session_ended'); }
		// Independent read: a brief network failure must not interrupt recording or submission.
		const brief = await this.api.getTaskBrief(this.auth, signal);
		if (signal.aborted || !this.canViewTaskBrief || metadata !== this.metadata
			|| generation !== this.generation || recordingId !== this.recording.sessionId) { throw new AssessmentApiError('cancelled'); }
		return brief;
	}
	get pendingSubmissionRequestId(): string | undefined {
		return this.hasSubmissionIntent && !this.archiving ? this.metadata?.submitRequestId : undefined;
	}
	private get hasSubmissionIntent(): boolean {
		return this.metadata?.phase === 'submission_pending' || this.metadata?.phase === 'stopping';
	}
	private get captureRecovery(): AssessmentView['captureRecovery'] {
		const status = this.metadata?.serverStatus;
		if (!status?.localRecordingSessionIds.length || this.phase !== 'recovery' || this.hasSubmissionIntent || this.submitting) { return; }
		if (status.state === 'revoked' || this.captureInterruption === 'consent_required'
			|| ['authentication', 'protocol', 'storage', 'rejected'].includes(this.reason ?? '')) { return 'blocked'; }
		if (status.state === 'expired' || this.captureInterruption === 'session_ended'
			|| status.state === 'active' && this.remainingCaptureMs(status) <= 0) { return 'submit'; }
		if (status.state === 'active') {
			return ['authentication', 'consent_required', 'protocol', 'storage', 'rejected'].includes(this.captureInterruption ?? '') ? 'blocked' : 'resume';
		}
	}
	observeView(listener: (view: AssessmentView) => void): { dispose(): void } {
		this.viewListeners.add(listener);
		return { dispose: () => { this.viewListeners.delete(listener); } };
	}
	get view(): AssessmentView {
		const status = this.metadata?.serverStatus;
		const mode = this.metadata?.connection.mode ?? (this.api.mode === 'unavailable' ? undefined : this.api.mode);
		const { archives, lastVerifiedSubmissionAt } = this.archiveIndex;
		const remainingMsEstimate = this.estimateRemainingTime(status);
		return { state: this.phase, ...(this.lastStart ? { lastStart: { ...this.lastStart } } : {}), ...(this.archiving ? { archiving: true } : {}),
			...(this.lastSubmission ? { lastSubmission: { ...this.lastSubmission } } : {}), ...(this.submitting ? { submissionInProgress: true } : {}),
			...(this.hasSubmissionIntent ? { submissionRequested: true } : {}), captureRecovery: this.captureRecovery,
			...(archives.length ? { archivedCount: archives.length, archivedUnconfirmedCount: archives.filter(item => !item.submissionConfirmed).length } : {}),
			...(lastVerifiedSubmissionAt ? { lastVerifiedSubmissionAt } : {}),
			...(mode ? { mode } : {}), ...(this.reason ? { reason: this.reason } : {}),
			...(status ? { serverTime: status.serverTime, serverState: status.state, ...(status.deadline ? { deadline: status.deadline,
				remainingMsAtLastCheck: Math.max(0, Date.parse(status.deadline) - Date.parse(status.serverTime)) } : {}) } : {}),
			...(remainingMsEstimate !== undefined ? { remainingMsEstimate } : {}),
			...(this.pendingEvents !== undefined ? { pendingEvents: this.pendingEvents } : {}), uploadConsent: this.consent, ...(this.delivery?.status ? { uploadStatus: this.delivery.status } : {}) };
	}
	isAssociatedSession(id: string): boolean { return this.metadata?.localRecordingSessionIds.includes(id) ?? false; }
	assessmentStartedAtForRecording(id: string): string | undefined {
		const status = this.metadata?.serverStatus;
		return this.metadata?.connection.mode === 'rails' && status?.state === 'active' && status.localRecordingSessionIds.includes(id)
			? status.startedAt : undefined;
	}
	reportCaptureInterruption(id: string, reason: AssessmentFailure | 'timeout'): void {
		if (!this.disposed && this.recording.sessionId === id && this.isAssociatedSession(id) && !this.submitting) {
			this.consent = false;
			if (this.captureInterruption !== 'consent_required') { this.captureInterruption = reason === 'timeout' ? 'unavailable' : reason; }
		}
	}
	/** Snapshot of this connection's recordings, including authorized recovery windows. */
	get associatedRecordingSessionIds(): readonly string[] { return [...(this.metadata?.localRecordingSessionIds ?? [])]; }
	/** General-purpose development uploader must never send assessment evidence to arbitrary credentials/endpoints. */
	allowsDevelopmentUpload(id: string): boolean { return this.initialized && this.phase !== 'error' && !this.archiving && !this.archivedRecordings.has(id) && !this.isAssociatedSession(id); }
	revokeUploadConsent(): Promise<void> {
		this.consent = false; ++this.generation; this.request?.abort();
		if (!this.submitting && this.metadata?.serverStatus.state === 'active' && this.metadata.serverStatus.localRecordingSessionIds.length) {
			this.captureInterruption = 'consent_required';
		}
		const disabling = this.delivery?.disable() ?? Promise.resolve();
		if (this.starting) { this.recording.stop(); }
		this.set(this.phase, 'consent_required');
		const auth = this.auth;
		if (!this.archiving && this.evidenceConsents && auth && this.metadata?.serverStatus.state !== 'submitted') {
			const tasks = (this.metadata?.localRecordingSessionIds ?? []).map(id => this.evidenceConsents!.revoke(auth, id, AbortSignal.timeout(this.requestTimeoutMs)));
			this.consentWork = Promise.all(tasks).then(() => {}, () => { this.set(this.phase, 'recovery_required'); });
		}
		return Promise.all([disabling, this.consentWork]).then(() => {});
	}
	initialize(): Promise<void> {
		return this.run(async () => {
			await this.loadArchiveIndex();
			this.metadata = await this.store.load(); this.initialized = true;
			if (!this.metadata) { this.set('unpaired'); return; }
			if (await this.hasVerifiedFinalization(this.metadata)) {
				await this.archiveCompletedAssessment(this.metadata);
				this.set('unpaired');
				return;
			}
			this.set('recovery'); await this.authenticate();
			await this.refresh();
			await this.recoverWorkflow();
			// A process restart cannot leave an old capture window implicitly open. No recording/upload is resumed.
			if (this.evidenceConsents && this.metadata.serverStatus.state !== 'submitted') {
				for (const id of this.metadata.localRecordingSessionIds) { await this.closeStoppedConsent(id); }
			}
		});
	}
	pair(code: string): Promise<void> {
		return this.run(async () => {
			if (this.archiving || this.recording.isRecording || this.recording.isStarting) { throw new AssessmentApiError('recording_busy'); }
			if (!this.initialized) { throw new AssessmentApiError('storage'); }
			const previous = this.canReconnect ? this.metadata : undefined;
			if (this.metadata && !previous) {
				if (await this.hasVerifiedFinalization(this.metadata)) {
					await this.archiveCompletedAssessment(this.metadata);
				} else {
					throw new AssessmentApiError('recovery_required');
				}
			}
			if (!/^[A-Za-z0-9-]{4,128}$/.test(code)) { throw new AssessmentApiError('rejected'); }
			const result = await this.call(signal => this.api.pair(code, signal, previous?.connection));
			if (this.archiveIndex.archives.some(item => item.assessmentKey === assessmentArchiveKey(result.connection)) || !validConnection(result.connection) || result.connection.mode !== this.api.mode || !validServerStatus(result.status, result.connection)
				|| result.status.localRecordingSessionIds.length || !/^[\x21-\x7e]{1,8192}$/.test(result.credential)) { throw new AssessmentApiError('protocol'); }
			if (previous && (result.connection.codingSessionId !== previous.connection.codingSessionId || result.connection.apiOrigin !== previous.connection.apiOrigin
				|| result.status.state !== 'paired')) { throw new AssessmentApiError('protocol'); }
			const credentialId = randomUUID();
			await this.store.putCredential(credentialId, result.credential);
			const metadata: AssessmentMetadata = { version: 1, connection: result.connection, credentialId, phase: 'paired',
				localRecordingSessionIds: [], serverStatus: result.status, submitRequestId: previous?.submitRequestId ?? randomUUID() };
			await this.store.save(metadata);
			this.lastStart = undefined; this.lastSubmission = undefined;
			this.metadata = metadata; this.statusReceivedAt = undefined; this.reconnectCandidate = undefined; this.captureInterruption = undefined;
			this.auth = { connection: result.connection, credential: result.credential }; this.initialized = true; this.set('paired');
		});
	}
	start(): Promise<void> {
		const generation = this.generation;
		return this.run(async () => {
			if (this.archiving || this.phase === 'submitted') { return; }
			this.startStep('requested');
			if (this.recording.isRecording && this.isAssociatedSession(this.recording.sessionId!)) { this.startStep('assessment_active', 'active'); this.set('active'); return; }
			if (this.recording.isRecording || this.recording.isStarting) {
				this.startStep(this.recording.isRecording ? 'manual_recording_active' : 'recording_start_pending', 'failed', 'recording_busy');
				this.set(this.phase, 'recording_busy'); return;
			}
			if (!this.metadata) { throw new AssessmentApiError('rejected'); }
			if (this.hasSubmissionIntent || this.metadata.phase === 'submitted') { throw new AssessmentApiError('recovery_required'); }
			if (this.evidence.validateStartWorkspace) { await this.evidence.validateStartWorkspace(); }
			if (this.disposed || generation !== this.generation) { throw new AssessmentApiError('cancelled'); }
			this.startStep('credential_check'); await this.authenticate();
			this.startStep('server_status'); await this.refresh();
			if (this.disposed || generation !== this.generation) { throw new AssessmentApiError('cancelled'); }
			if (this.recording.isRecording || this.recording.isStarting) {
				this.startStep(this.recording.isRecording ? 'manual_recording_active' : 'recording_start_pending', 'failed', 'recording_busy');
				this.set(this.phase, 'recording_busy'); return;
			}
			if (!['paired', 'active'].includes(this.metadata.serverStatus.state) || this.remainingCaptureMs(this.metadata.serverStatus) <= 0) {
				throw new AssessmentApiError('session_ended');
			}
			if (this.metadata.localRecordingSessionIds.length) {
				// Recover an uncertain previous start before creating another recording, including without a reload.
				await this.recoverWorkflow();
				if (this.captureInterruption === 'consent_required') { throw new AssessmentApiError('consent_required'); }
				if (this.evidenceConsents) { for (const id of this.metadata.localRecordingSessionIds) { await this.closeStoppedConsent(id); } }
			}
			if (this.disposed || generation !== this.generation) { throw new AssessmentApiError('cancelled'); }
			this.set('starting'); this.starting = true;
			try {
				if (this.workflow && this.api.mode === 'rails') { this.startStep('workflow_preflight'); await this.call(signal => this.workflow!.prepare(this.auth!, signal)); }
				// The production callback presents one explicit workflow notice; manual recording remains unchanged.
				this.startStep('recording_consent'); await this.recording.start();
				if (this.workflow && !this.recording.isRecording && this.metadata.serverStatus.state === 'paired' && !this.metadata.localRecordingSessionIds.length) {
					const step = this.lastStart?.step;
					if (step && step !== 'recording_consent' && step !== 'recording_consent_declined') { this.startStep(step, 'failed', 'consent_required'); }
					this.consent = false; await this.save('paired'); this.set('paired', 'consent_required'); return;
				}
				if (!this.recording.isRecording || !this.isAssociatedSession(this.recording.sessionId!)) { throw new AssessmentApiError('consent_required'); }
				this.captureInterruption = undefined;
				this.startStep('recording_activation'); await this.save('active');
				this.startStep('assessment_active', 'active'); this.set('active'); await this.enableDelivery();
			} finally { this.starting = false; }
		});
	}
	stopAndSubmit(): Promise<void> {
		if (this.archiving) { return this.archiveWork ?? Promise.resolve(); }
		++this.generation; this.request?.abort();
		if (this.starting) { this.recording.stop(); }
		// Stop must run after a cancelled/unfinished start, rather than sharing its promise.
		const previous = this.busy;
		return (previous ?? Promise.resolve()).then(() => this.run(async () => {
			if (!this.metadata) { throw new AssessmentApiError('rejected'); }
			if (this.archiving || this.phase === 'submitted') { return; }
			if (this.recording.isRecording && !this.isAssociatedSession(this.recording.sessionId!)) { throw new AssessmentApiError('recording_busy'); }
			if (!this.metadata.localRecordingSessionIds.length && this.metadata.serverStatus.state === 'paired') {
				this.consent = false; await this.save('paired'); this.set('paired'); return;
			}
			this.submitting = true; const generation = this.generation;
			try {
				this.submissionStep('stop_capture');
				const local = this.recording.sessionId;
				this.set('stopping');
				if (local) {
					this.evidence.prepareStopForSubmission?.(local);
					this.recording.stop();
				}
				this.submissionStep('save_intent');
				await this.save('submission_pending'); // Durable intent prevents recording restart even if closure fails.
				this.submissionStep('disable_delivery');
				await this.delivery?.disable();
				this.submissionStep('flush_capture');
				for (const id of this.metadata.localRecordingSessionIds) { await this.evidence.flushStopped(id); }
				this.submissionStep('authentication'); await this.authenticate();
				this.submissionStep('server_status'); await this.refresh();
				if (this.metadata.serverStatus.state === 'submitted') {
					this.submissionStep('validate_receipt', 'submitted'); return; // Verified recovery receipt, no consent mutations/uploads.
				}
				if (!['active', 'expired'].includes(this.metadata.serverStatus.state)) { throw new AssessmentApiError('session_ended'); }
				this.submissionStep('close_windows');
				for (const id of this.metadata.localRecordingSessionIds) {
					if (this.evidenceConsents) { await this.closeStoppedConsent(id); }
				}
				let frozen: AssessmentFinalizationRequest | undefined;
				this.submissionStep('freeze_manifest');
				if (this.metadata.connection.mode === 'rails') { frozen = await this.freeze(); }
				if (!this.consent) {
					this.submissionStep('upload_consent');
					const generation = this.generation;
					const accepted = await this.confirmUpload(new URL(this.metadata.connection.uploadEndpoint).hostname);
					if (!accepted || this.disposed || generation !== this.generation) { throw new AssessmentApiError('consent_required'); }
					this.consent = true;
				}
				this.submissionStep('enable_delivery'); await this.enableDelivery();
				this.submissionStep('drain_uploads');
				if (this.delivery?.drain) { await this.call(signal => this.delivery!.drain!(this.metadata!.localRecordingSessionIds, signal)); }
				this.submissionStep('reconcile_evidence');
				const evidence = await this.evidence.getStatus(this.metadata.localRecordingSessionIds); this.pendingEvents = evidence.pendingEvents;
				if (evidence.pendingEvents || evidence.missingSessions || !this.metadata.localRecordingSessionIds.length) {
					this.submissionStep('reconcile_evidence', 'pending', 'evidence_pending'); this.set('submission_pending', 'evidence_pending'); return;
				}
				// Stop the only delivery driver before reconciliation; no batches may race successful finalization.
				this.submissionStep('disable_delivery'); await this.delivery?.disable();
				this.submissionStep('reconcile_evidence');
				if (frozen && (await this.freeze()).recordings.reduce((sum, row) => sum + row.event_count, 0) !== evidence.totalEvents) {
					throw new AssessmentApiError('recovery_required');
				}
				if (!this.consent || generation !== this.generation || this.disposed) { throw new AssessmentApiError('consent_required'); }
				this.submissionStep('finalize');
				const status = await this.call(signal => this.api.submit(this.auth!, { requestId: this.metadata!.submitRequestId,
					localRecordingSessionIds: [...this.metadata!.localRecordingSessionIds], retainedEventCount: evidence.totalEvents,
					...(frozen ? { finalization: frozen } : {}) }, signal));
				this.submissionStep('validate_receipt'); this.accept(status);
				if (status.state !== 'submitted' || frozen && !receiptMatches(status.submission, frozen)) { throw new AssessmentApiError('protocol'); }
				this.submissionStep('save_receipt'); this.consent = false; await this.save('submitted');
				this.submissionStep('save_receipt', 'submitted'); this.set('submitted');
			} catch (error) {
				this.submissionStep(this.lastSubmission!.step, 'failed', error instanceof AssessmentApiError ? error.code : 'unavailable');
				throw error;
			} finally { this.submitting = false; this.notifyView(); }

		}));
	}
	enableUploads(): Promise<void> {
		return this.run(async () => {
			if (this.archiving || this.phase === 'submitted') { return; }
			if (!this.metadata || !this.delivery || this.metadata.connection.mode !== 'rails') { throw new AssessmentApiError('unavailable'); }
			await this.authenticate(); await this.refresh();
			if (this.metadata.serverStatus.state !== 'active' || !this.metadata.localRecordingSessionIds.length) { throw new AssessmentApiError('consent_required'); }
			const generation = this.generation;
			const accepted = await this.confirmUpload(new URL(this.metadata.connection.uploadEndpoint).hostname);
			if (!accepted || generation !== this.generation || this.disposed) { this.consent = false; await this.delivery?.disable(); this.set(this.phase, 'consent_required'); return; }
			await this.evidence.disableDevelopmentUploads(); this.consent = true; await this.enableDelivery(); this.set(this.phase);
		});
	}
	revokeCredential(): Promise<void> {
		if (this.archiving) { return this.archiveWork ?? Promise.resolve(); }
		this.consent = false; ++this.generation; this.request?.abort(); void this.delivery?.disable().catch(() => {});
		if (this.starting) { this.recording.stop(); }
		const previous = this.busy;
		return (previous ?? Promise.resolve()).then(() => this.run(async () => {
			if (!this.metadata || !this.api.revokeCredential) { throw new AssessmentApiError('unavailable'); }
			await this.revokeUploadConsent();
			const id = this.recording.sessionId;
			if (id && this.isAssociatedSession(id)) { this.recording.stop(); await this.evidence.flushStopped(id); }
			await this.authenticate(); await this.call(signal => this.api.revokeCredential!(this.auth!, signal));
			this.auth = undefined;
			await this.store.deleteCredential?.(this.metadata.credentialId);
			await this.save('recovery'); this.set('recovery', 'authentication');
		}));
	}
	/** Explicit local archival only. Authentication failure never invokes this automatically. */
	archive(confirm: (summary: { submissionConfirmed: boolean }) => Promise<boolean>): Promise<void> {
		if (this.archiveWork) { return this.archiveWork; }
		const operation = (async () => {
			if (this.disposed) { return; }
			if (!this.metadata) { this.set(this.initialized ? 'unpaired' : 'error', this.initialized ? undefined : 'storage'); return; }
			const connectionId = this.metadata.credentialId;
			const confirmed = this.metadata.phase === 'submitted' && this.metadata.connection.mode === 'rails' && !!this.metadata.serverStatus.submission;
			if (!await confirm({ submissionConfirmed: confirmed })) { return; }
			if (this.disposed || this.metadata?.credentialId !== connectionId) { return; }
			if (this.recording.isRecording && !this.isAssociatedSession(this.recording.sessionId!) || this.recording.isStarting && !this.starting) {
				this.set(this.phase, 'recording_busy'); return;
			}
			this.archiving = true; this.consent = false; ++this.generation; this.request?.abort();
			if (this.starting) { this.recording.stop(); }
			await this.delivery?.disable();
			await this.busy; // A cancelled start/finalize cannot publish metadata after the archive.
			await this.run(async () => {
				try {
					if (!this.metadata || !this.store.archive || !this.store.getArchiveIndex) { throw new AssessmentApiError('storage'); }
					const previousPhase = this.metadata.phase; const lastFailure = this.reason;
					this.set('recovery');
					await this.evidence.disableDevelopmentUploads(); await this.delivery?.disable();
					const local = this.recording.sessionId;
					if (local && this.isAssociatedSession(local)) { this.recording.stop(); }
					// Drain any previously initiated close; no new network consent mutation is
					// required to archive a deleted/unavailable Rails session. Its state is preserved.
					await this.consentWork; await Promise.allSettled([...this.closingSessions.values()]); await this.delivery?.disable();
					for (const id of this.metadata.localRecordingSessionIds) { await this.evidence.flushStopped(id); }
					const snapshot: AssessmentArchive = { version: 1, archiveId: this.metadata.credentialId, archivedAt: new Date().toISOString(),
						metadata: structuredClone(this.metadata), previousPhase, ...(lastFailure ? { lastFailure } : {}),
						submissionConfirmed: this.metadata.phase === 'submitted' && this.metadata.connection.mode === 'rails' && !!this.metadata.serverStatus.submission,
						remoteDisposition: 'unverified' };
					await this.store.archive(snapshot); // Atomic encrypted snapshot + quarantine, BEFORE clearing memory.
					await this.loadArchiveIndex();
					if (!this.archiveIndex.archives.some(item => item.archiveId === connectionId)) { throw new AssessmentApiError('storage'); }
					this.metadata = undefined; this.auth = undefined; this.pendingEvents = undefined; this.lastStart = undefined; this.lastSubmission = undefined;
					this.captureInterruption = undefined; this.closingSessions.clear(); clearTimeout(this.captureDeadlineTimer);
					this.initialized = true; this.set('unpaired');
				} catch {
					// Even an unknown commit outcome keeps this host blocked until retry/reload
					// verifies the authoritative encrypted marker. Never resurrect or overwrite it.
					this.set('recovery', 'storage');
				}
			});
		})().catch(() => { this.set(this.metadata ? 'recovery' : 'error', 'storage'); })
			.finally(() => { this.archiving = false; this.set(this.phase, this.reason); if (this.archiveWork === operation) { this.archiveWork = undefined; } });
		this.archiveWork = operation; return operation;
	}
	private async loadArchiveIndex(): Promise<void> {
		const index = await this.store.getArchiveIndex?.() ?? { archives: [] };
		this.archiveIndex = index; this.archivedRecordings.clear();
		for (const entry of index.archives) { for (const id of entry.recordingSessionIds) { this.archivedRecordings.add(id); } }
	}

	/** Production recording/workspace diagnostics apply only to an ongoing assessment start. */
	reportStartPrerequisite(step: AssessmentStartStep): void { if (this.starting) { this.startStep(step); } }
	private startStep(step: AssessmentStartStep, status: AssessmentStartDiagnostic['status'] = 'running', reason?: AssessmentFailure): void {
		this.lastStart = { step, status, ...(reason ? { reason } : {}) };
		try { this.onStartDiagnostic({ ...this.lastStart }); } catch { /* Fixed diagnostic observers cannot change authorization. */ }
	}
	private submissionStep(step: AssessmentSubmissionDiagnostic['step'], status: AssessmentSubmissionDiagnostic['status'] = 'running', reason?: AssessmentFailure): void {
		this.lastSubmission = { step, status, ...(reason ? { reason } : {}) };
		try { this.onSubmissionDiagnostic({ ...this.lastSubmission }); } catch { /* Safe diagnostics cannot change submission. */ }
		this.notifyView();
	}
	private async enableDelivery(): Promise<void> {
		if (this.archiving || this.disposed || !this.delivery || !this.metadata || !this.consent || !['active', 'expired'].includes(this.metadata.serverStatus.state) || this.metadata.connection.mode !== 'rails') { return; }
		try { await this.delivery.enable(this.metadata, () => this.consent && !this.disposed); }
		catch { this.set(this.phase, 'evidence_pending'); } // Network delivery cannot stop or block local collectors.
	}
	showStatus(): Promise<void> {
		if (this.submitting) { this.notifyView(); return Promise.resolve(); }
		if (this.starting && this.lastStart?.status === 'running') { this.set(this.phase, this.reason); return Promise.resolve(); }
		if (this.archiving) { return this.archiveWork ?? Promise.resolve(); }
		return this.run(async () => {
			if (this.metadata) {
				if (this.phase === 'submitted' || await this.hasVerifiedFinalization(this.metadata)) { return; }
				await this.authenticate();
				await this.refresh();
				if (this.metadata.connection.mode === 'rails') {
					this.pendingEvents = (await this.evidence.getStatus(this.metadata.localRecordingSessionIds)).pendingEvents;
				}
			} else if (this.phase !== 'submitted') {
				this.set('unpaired');
			}
		});
	}
	/** Optional disclosure actions must never invoke run(), stop capture or replace assessment recovery state. */
	async withDisclosureContext<T>(grant: boolean, operation: (context: DisclosureContext) => Promise<T>): Promise<T> {
		const available = () => this.initialized && !this.disposed && !this.archiving && !this.starting && !this.submitting && !this.busy
			&& this.metadata?.connection.mode === 'rails';
		if (!available()) { throw new AssessmentApiError('recovery_required'); }
		await this.authenticate();
		const metadata = this.metadata!; const generation = this.generation;
		const currentRecording = this.recording.isRecording && this.isAssociatedSession(this.recording.sessionId!) ? this.recording.sessionId : undefined;
		const current = () => !!available() && this.metadata === metadata && this.generation === generation
			&& (!grant || this.phase === 'active' && this.consent && currentRecording !== undefined && this.recording.isRecording && this.recording.sessionId === currentRecording);
		if (!current()) { throw new AssessmentApiError('consent_required'); }
		return operation({ auth: this.auth!, localSessionIds: [...metadata.localRecordingSessionIds], currentRecording, current });
	}

	private closeStoppedConsent(id: string): Promise<void> {
		const previous = this.closingSessions.get(id); if (previous) { return previous; }
		const auth = this.auth;
		const work = (async () => {
			await this.delivery?.disable();
			await this.evidence.flushStopped(id);
			if (auth && this.evidenceConsents) { await this.evidenceConsents.close(auth, id, AbortSignal.timeout(this.requestTimeoutMs)); }
			if (!this.submitting && !this.archiving) { await this.enableDelivery(); }
		})();
		this.closingSessions.set(id, work);
		this.consentWork = work.catch(error => {
			this.closingSessions.delete(id);
			if (this.disposed || this.archiving || !this.isAssociatedSession(id)) { return; }
			if (this.hasSubmissionIntent) { this.set('submission_pending', 'recovery_required'); }
			else if (this.phase === 'recovery' && !this.submitting) {
				const reason = error instanceof AssessmentApiError ? error.code : 'unavailable';
				this.set('recovery', this.captureInterruption ?? reason);
			}
		});
		return work;
	}

	private async recoverWorkflow(): Promise<void> {
		if (!this.workflow || !this.metadata?.localRecordingSessionIds.length) { return; }
		const result = await this.call(signal => this.workflow!.recover(this.auth!, this.metadata!.localRecordingSessionIds, signal));
		if (result.permissionsWithdrawn && !this.hasSubmissionIntent && this.metadata.serverStatus.state === 'active') {
			this.captureInterruption = 'consent_required';
			this.set('recovery', this.captureInterruption);
		}
	}

	private async authenticate(): Promise<void> {
		if (!this.metadata || this.api.mode !== this.metadata.connection.mode) { throw new AssessmentApiError('unavailable'); }
		await this.loadArchiveIndex();
		if (this.archiveIndex.archives.some(item => item.archiveId === this.metadata!.credentialId || item.assessmentKey === assessmentArchiveKey(this.metadata!.connection))) { throw new AssessmentApiError('recovery_required'); }
		this.auth = undefined;
		const credential = await this.store.getCredential(this.metadata.credentialId);
		if (!credential || !/^[\x21-\x7e]{1,8192}$/.test(credential)) { throw new AssessmentApiError('authentication'); }
		this.auth = { connection: this.metadata.connection, credential };
	}
	private async refresh(): Promise<void> {
		const status = await this.call(signal => this.api.getStatus(this.auth!, signal));
		await this.reconcileStatus(status);
	}
	/** Recover a display estimate after a sleep or clock change without blocking a user action on the network. */
	async checkDeadlineClock(): Promise<void> {
		const metadata = this.metadata; const auth = this.auth; const previous = metadata?.serverStatus;
		if (!metadata || !auth || previous?.state !== 'active' || !previous.deadline || this.busy || this.disposed || this.archiving || this.submitting) { return; }
		const generation = this.generation;
		const requestedAt = this.readClock();
		const status = await this.api.getStatus(auth, AbortSignal.timeout(this.requestTimeoutMs)).catch(() => undefined);
		if (!status || this.disposed || this.busy || this.generation !== generation || this.metadata !== metadata
			|| this.auth !== auth || metadata.serverStatus !== previous) { return; }
		this.responseRequestedAt.set(status, requestedAt);
		await this.run(() => this.reconcileStatus(status));
	}
	private async reconcileStatus(status: AssessmentServerStatus): Promise<void> {
		// Verify recovery receipts before replacing the last accepted snapshot. A malformed
		// status must not poison immutable receipt comparisons on the next retry.
		if (this.metadata!.connection.mode === 'rails' && status.state === 'submitted'
			&& !receiptMatches(status.submission, await this.freeze(true))) { throw new AssessmentApiError('protocol'); }
		this.accept(status);
		this.reconnectCandidate = undefined;
		// Reconcile an interrupted start only after the server explicitly reports its durable bindings.
		const unbound = this.metadata!.localRecordingSessionIds.filter(id => !status.localRecordingSessionIds.includes(id));
		if (unbound.length) {
			const evidence = await this.evidence.getStatus(unbound);
			if (evidence.totalEvents) { throw new AssessmentApiError('recovery_required'); }
			this.metadata!.localRecordingSessionIds = this.metadata!.localRecordingSessionIds.filter(id => !unbound.includes(id));
		}
		if (['expired', 'revoked', 'submitted'].includes(status.state) && this.recording.isRecording && this.isAssociatedSession(this.recording.sessionId!)) {
			const id = this.recording.sessionId!; this.recording.stop(); await this.evidence.flushStopped(id);
		}
		if (status.state === 'submitted') {
			await this.delivery?.disable(); this.consent = false;
			const evidence = await this.evidence.getStatus(this.metadata!.localRecordingSessionIds);
			if (evidence.pendingEvents || evidence.missingSessions || !this.metadata!.localRecordingSessionIds.length) {
				this.pendingEvents = evidence.pendingEvents; await this.save('submission_pending'); this.set('submission_pending', 'evidence_pending'); return;
			}
		}
		if (status.state === 'active' && Date.parse(status.deadline!) <= Date.parse(status.serverTime)) { throw new AssessmentApiError('session_ended'); }
		const phase = status.state === 'submitted' ? 'submitted' : this.hasSubmissionIntent
			? 'submission_pending' : status.state === 'paired' ? 'paired' : this.recording.isRecording && this.isAssociatedSession(this.recording.sessionId!) ? 'active' : 'recovery';
		const reason = ['expired', 'revoked'].includes(status.state) ? 'session_ended'
			: phase === 'submission_pending' && !this.submitting ? this.reason ?? 'recovery_required'
				: phase === 'recovery' ? this.captureInterruption : undefined;
		await this.save(phase); this.set(phase, reason);
	}
	private accept(status: AssessmentServerStatus): void {
		const metadata = this.metadata!;
		if (!validServerStatus(status, metadata.connection) || status.localRecordingSessionIds.some(id => !metadata.localRecordingSessionIds.includes(id))
			|| metadata.serverStatus.localRecordingSessionIds.some(id => !status.localRecordingSessionIds.includes(id))
			|| metadata.serverStatus.deadline && (status.deadline !== metadata.serverStatus.deadline || status.startedAt !== metadata.serverStatus.startedAt)
			|| Date.parse(status.serverTime) < Date.parse(metadata.serverStatus.serverTime)
			|| metadata.connection.mode === 'rails' && status.state === 'submitted' && status.submission?.request_id !== metadata.submitRequestId
			|| metadata.serverStatus.submission && (!status.submission || Object.entries(metadata.serverStatus.submission).some(([key, value]) => status.submission![key as keyof typeof status.submission] !== value))) { throw new AssessmentApiError('protocol'); }
		metadata.serverStatus = structuredClone(status);
		this.statusReceivedAt = this.responseRequestedAt.get(status) ?? this.readClock(); this.scheduleCaptureDeadline();
	}
	private scheduleCaptureDeadline(): void {
		clearTimeout(this.captureDeadlineTimer);
		const status = this.metadata?.serverStatus;
		if (this.disposed || status?.state !== 'active' || !status.deadline) { return; }
		this.captureDeadlineTimer = setTimeout(() => {
			const id = this.recording.sessionId;
			if (!this.disposed && !this.archiving && !this.submitting && id && this.isAssociatedSession(id)) {
				this.captureInterruption ??= 'session_ended';
				this.recording.stop();
			}
			this.notifyView();
		}, Math.max(0, Math.ceil(this.remainingCaptureMs(status))));
		this.captureDeadlineTimer.unref?.();
	}
	private remainingCaptureMs(status: AssessmentServerStatus, now = this.readClock().monotonic): number {
		// Rails timing plus monotonic elapsed time; changing the local clock cannot extend capture.
		return status.deadline ? Date.parse(status.deadline) - Date.parse(status.serverTime)
			- Number(now - (this.statusReceivedAt?.monotonic ?? now)) / 1000000 : Infinity;
	}
	private estimateRemainingTime(status: AssessmentServerStatus | undefined): number | undefined {
		if (!status?.deadline || status.state !== 'active' || !this.statusReceivedAt) { return; }
		const now = this.readClock();
		const elapsed = Number(now.monotonic - this.statusReceivedAt.monotonic) / 1000000;
		// The wall clock is only a signal to recheck with Rails. It supplies no time to the estimate.
		if (Math.abs(now.wall - this.statusReceivedAt.wall - elapsed) > clockDriftToleranceMs) { return; }
		return Math.max(0, this.remainingCaptureMs(status, now.monotonic));
	}
	private async freeze(existingOnly = false): Promise<AssessmentFinalizationRequest> {
		if (!this.metadata || !this.evidence.freezeFinalization) { throw new AssessmentApiError('recovery_required'); }
		try { return await this.evidence.freezeFinalization({ codingSessionId: this.metadata.connection.codingSessionId,
			origin: this.metadata.connection.apiOrigin, requestId: this.metadata.submitRequestId,
			localRecordingSessionIds: [...this.metadata.localRecordingSessionIds] }, existingOnly); }
		catch { throw new AssessmentApiError('recovery_required'); }
	}
	private async hasVerifiedFinalization(metadata: AssessmentMetadata): Promise<boolean> {
		if (metadata.phase !== 'submitted' || metadata.serverStatus.state !== 'submitted') { return false; }
		if (!Array.isArray(metadata.localRecordingSessionIds) || metadata.localRecordingSessionIds.length === 0) { return false; }
		try {
			const evidence = await this.evidence.getStatus(metadata.localRecordingSessionIds);
			if (evidence.pendingEvents > 0 || evidence.missingSessions > 0) { return false; }
			if (metadata.connection.mode === 'rails') {
				const receipt = metadata.serverStatus.submission;
				if (!validSubmissionReceipt(receipt)) { return false; }
				if (receipt.request_id !== metadata.submitRequestId) { return false; }
				if (receipt.recording_count !== metadata.localRecordingSessionIds.length) { return false; }
				if (receipt.event_count !== evidence.totalEvents) { return false; }
				if (!this.evidence.freezeFinalization) { return false; }
				const frozen = await this.evidence.freezeFinalization({
					codingSessionId: metadata.connection.codingSessionId,
					origin: metadata.connection.apiOrigin,
					requestId: metadata.submitRequestId,
					localRecordingSessionIds: [...metadata.localRecordingSessionIds]
				}, true);
				if (!receiptMatches(receipt, frozen)) { return false; }
			}
			return true;
		} catch {
			return false;
		}
	}
	private async archiveCompletedAssessment(metadata: AssessmentMetadata): Promise<void> {
		if (this.store.archive) {
			const snapshot: AssessmentArchive = {
				version: 1,
				archiveId: metadata.credentialId,
				archivedAt: new Date().toISOString(),
				metadata: structuredClone(metadata),
				previousPhase: 'submitted',
				submissionConfirmed: metadata.connection.mode === 'rails' && !!metadata.serverStatus.submission,
				remoteDisposition: 'unverified'
			};
			try {
				await this.store.archive(snapshot);
				await this.loadArchiveIndex();
			} catch (error) {
				if (!(error instanceof AssessmentApiError && error.code === 'storage')) {
					throw error;
				}
			}
		}
		this.metadata = undefined;
		this.auth = undefined;
		this.pendingEvents = undefined;
		this.lastStart = undefined;
		this.lastSubmission = undefined;
		this.captureInterruption = undefined;
	}
	private async save(phase: AssessmentState): Promise<void> {
		this.metadata!.phase = phase;
		try { await this.store.save(this.metadata!); } catch { throw new AssessmentApiError('storage'); }
	}
	private async call<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (this.disposed) { throw new AssessmentApiError('cancelled'); }
		const controller = new AbortController(); this.request = controller; const requestedAt = this.readClock();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const response = await Promise.race([operation(controller.signal), new Promise<never>((_, reject) => {
				controller.signal.addEventListener('abort', () => reject(new AssessmentApiError('cancelled')), { once: true });
				timer = setTimeout(() => { reject(new AssessmentApiError('unavailable')); controller.abort(); }, this.requestTimeoutMs);
			})]);
			if (response && typeof response === 'object') { this.responseRequestedAt.set(response, requestedAt); }
			return response;
		} finally { clearTimeout(timer); if (this.request === controller) { this.request = undefined; } }
	}
	private run(action: () => Promise<void>): Promise<void> {
		if (this.busy) { return this.busy; }
		if (this.disposed) { return Promise.resolve(); }
		const operation = Promise.resolve().then(action).catch(async error => {
			const reason: AssessmentFailure = error instanceof AssessmentApiError ? error.code : 'unavailable';
			if (reason === 'authentication') { this.reconnectCandidate = this.metadata; }
			if (this.lastStart?.status === 'running') {
				this.startStep(error instanceof AssessmentStartBlocked ? error.step : this.lastStart.step, 'failed', reason);
			}
			if (this.recording.isRecording && this.isAssociatedSession(this.recording.sessionId!)) {
				const id = this.recording.sessionId!;
				this.reportCaptureInterruption(id, reason);
				this.recording.stop(); try { await this.evidence.flushStopped(id); } catch { /* Recovery remains required. */ }
			}
			this.consent = false; await this.delivery?.disable();
			const phase = this.hasSubmissionIntent ? 'submission_pending' : this.metadata ? 'recovery' : 'error';
			this.set(phase, reason);
			if (this.metadata) { try { await this.save(phase); } catch { this.set('error', 'storage'); } }
		}).finally(() => { if (this.busy === operation) { this.busy = undefined; } });
		this.busy = operation; return operation;
	}
	private set(phase: AssessmentState, reason?: AssessmentFailure): void {
		this.phase = phase; this.reason = reason; this.notifyView();
	}
	private notifyView(): void {
		for (const listener of [this.onChange, ...this.viewListeners]) {
			try { listener(this.view); } catch { /* Presentation cannot change authorization or submission. */ }
		}
	}
	async dispose(): Promise<void> {
		clearTimeout(this.captureDeadlineTimer);
		this.disposed = true; ++this.generation; this.request?.abort(); if (this.starting) { this.recording.stop(); }
		if (!this.archiving && this.evidenceConsents && this.recording.isRecording && this.isAssociatedSession(this.recording.sessionId!)) {
			const id = this.recording.sessionId!; this.recording.stop();
			try { await this.closeStoppedConsent(id); } catch { /* Durable close intent remains pending; never claim remote success. */ }
		}
		await this.archiveWork; await this.busy; await this.consentWork; this.consent = false; await this.delivery?.disable(); this.lifecycle.dispose(); this.auth = undefined; this.viewListeners.clear();
	}
}
