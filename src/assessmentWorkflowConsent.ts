import { createHash, randomUUID } from 'node:crypto';
import type { SecretStorage } from 'vscode';
import type { RecordingController } from './recording';
import { AssessmentApiError, type AssessmentAuthentication, type AssessmentServerStatus } from './assessmentApiClient';
import { assessmentArchiveKey } from './assessmentStorage';
import { AssessmentStartBlocked } from './assessmentStartDiagnostics';
import { canonicalSha256 } from './canonicalJson';
import { DISCLOSURE_SOURCE_LABELS } from './assessmentDisclosure';
import { nativeSessionVersion, nativeIdentityDigest, validNativeSourceBundle, type NativeIdeProvider, type NativeProvider, type NativeSessionIdentity, type NativeSourceBundle } from './assessmentNativeSession';
import { PRIVACY_EVENT_TYPES } from './privacyFilter';
import type { LocalEventQueue } from './localEventQueue';
import type { ProcessingState } from './processingConsent';
import { RailsWorkflowConsentClient, type WorkflowReceipts } from './railsWorkflowConsentClient';
import { validWorkflowStartBundle, validWorkflowPolicy, workflowConsentNotice, workflowSourceCategories, WORKFLOW_CONSENT_VERSION,
 WORKSPACE_UPLOAD_EVENT_TYPES,
 validWorkflowSourceBundle, type WorkflowPolicy, type WorkflowProvider, type WorkflowStartBundle, type WorkflowSourceBundle } from './assessmentWorkflowContract';

type Queue = Pick<LocalEventQueue, 'getEvidenceConsent' | 'setEvidenceConsent' | 'setDisclosureConsent' | 'confirmDisclosureConsent' | 'suspendDisclosureCapture'>;
interface Ledger { credentialDigest: string; bundle: WorkflowStartBundle; policy: WorkflowPolicy; locallyRevoked: boolean }
interface Live { auth: AssessmentAuthentication; recordingId: string; ledger: Ledger; confirmedAt: bigint }
const AUTHORIZATION_FRESHNESS_MS = 5000;
export interface WorkflowRefreshFailure {
 stage: 'request' | 'authorization' | 'local_confirmation' | 'local_suspension';
 reason: 'timeout' | 'authentication' | 'protocol' | 'rejected' | 'cancelled' | 'unavailable' | 'storage' | 'consent_required' | 'session_ended';
 elapsedMs: number;
}
export interface AssessmentWorkflowLifecycle {
 prepare(auth: AssessmentAuthentication, signal: AbortSignal): Promise<void>;
 start(auth: AssessmentAuthentication, id: string, signal: AbortSignal): Promise<AssessmentServerStatus>;
 recover(auth: AssessmentAuthentication, ids: readonly string[], signal: AbortSignal): Promise<{ permissionsWithdrawn: boolean }>;
}
export function createWorkflowBundle(id: string, policy: WorkflowPolicy, workspaces: readonly string[]): WorkflowStartBundle {
 const uploadId = randomUUID(); const workspaceIds = [...workspaces].sort();
 const common = { local_recording_session_id: id, upload_request_id: uploadId, approved_workspace_ids: workspaceIds,
  categories: ['code_changes' as const], approved_source_sessions: [] };
 return { intent: { request_id: id, local_recording_session_id: id, consent_version: WORKFLOW_CONSENT_VERSION, approval_action: 'approve_assessment_workflow',
   approved_workspace_ids: workspaceIds, providers: [...policy.providers].sort(), processing_policy_digest: policy.processor_policy.policy_digest },
  upload: { request_id: uploadId, local_recording_session_id: id, approval_action: 'approve_upload', consent_version: 'assessment-evidence.v1', scope: 'assessment_evidence',
   approved_workspace_ids: workspaceIds, event_types: [...(policy.providers.length ? PRIVACY_EVENT_TYPES : WORKSPACE_UPLOAD_EVENT_TYPES)].sort() },
  disclosure: { ...common, request_id: randomUUID(), approval_action: 'approve_recruiter_disclosure', consent_version: 'assessment-disclosure.v1', audience: 'job_owning_recruiter', purpose: 'assessment_review' },
  processing: { ...common, request_id: randomUUID(), approval_action: 'approve_assessment_ai_processing', consent_version: 'assessment-ai-processing.v2',
   purpose: 'assessment_performance_evaluation', retention_policy_version: 'assessment-report-retention.v1', external_processing_permitted: true,
   processor_scope: policy.processor_policy.processor_scope, processing_policy_digest: policy.processor_policy.policy_digest } };
}
/** No recording flag here: live capability is bound to RecordingController and never restored from disk. */
export class AssessmentWorkflowConsent implements AssessmentWorkflowLifecycle {
 private prepared?: { auth: AssessmentAuthentication; policy: WorkflowPolicy; workspaces: string[]; approved: boolean; recordingId?: string };
 private live?: Live;
 private generation = 0;
 private timer?: ReturnType<typeof setTimeout>;
 private pending: Promise<unknown> = Promise.resolve();
 private readonly listener: { dispose(): void };
 constructor(private readonly recording: RecordingController, private readonly queue: Queue,
  private readonly secrets: Pick<SecretStorage, 'get' | 'store'>, private readonly client: RailsWorkflowConsentClient,
  private readonly workspaceIds: () => string[], private readonly confirm: (notice: string, isCurrent: () => boolean, canIncludeAi: boolean) => Promise<boolean | 'workspace_only'>,
  private readonly recordProcessing: (auth: AssessmentAuthentication, state: ProcessingState) => Promise<void>,
  private readonly notice: (code: 'ready' | 'unavailable' | 'source_ready' | 'source_blocked' | 'withdrawn') => void = () => {},
  private readonly availableProviders: () => Promise<WorkflowProvider[]> = async () => ['claude', 'codex'],
  private readonly onRefreshFailure: (failure: WorkflowRefreshFailure, recordingId: string) => void = () => {},
  private readonly nowNs: () => bigint = () => process.hrtime.bigint(),
  private readonly nativeIdeProviders: () => readonly NativeIdeProvider[] = () => []) {
  this.listener = recording.addLifecycleListener({ prepare: async () => {}, started: () => this.schedule(), stopped: () => this.clear(),
   cancelled: id => { if (this.prepared?.recordingId === id || this.live?.recordingId === id) { this.clear(); } } });
 }
 async prepare(auth: AssessmentAuthentication, signal: AbortSignal): Promise<void> {
  this.clear(); const generation = this.generation; const advertised = await this.client.policy(auth, signal);
  const available = new Set<WorkflowProvider>((await this.availableProviders()).filter(source => source === 'codex' || source === 'claude'));
  const nativeIde = this.nativeIdeProviders();
  if (!available.has('codex') || nativeIde.length) {
   const ide = nativeIde.length ? await this.client.sessionCapabilities(auth, signal, true) : undefined;
   const native = ide ?? (available.has('codex') ? undefined : await this.client.sessionCapabilities(auth, signal));
   if (native?.modes.native_confirmed.includes('codex')) { available.add('codex'); }
   for (const source of nativeIde) {
    if (ide?.modes.native_confirmed.includes(source)) { available.add(source); }
   }
  }
  const policy: WorkflowPolicy = { ...advertised, providers: advertised.providers.filter(provider => available.has(provider)) };
  if (generation !== this.generation || signal.aborted || !validWorkflowPolicy(policy, auth.connection.codingSessionId)) { throw new AssessmentApiError('cancelled'); }
  this.prepared = { auth, policy, workspaces: [...this.workspaceIds()].sort(), approved: false };
 }
 async confirmRecording(current: () => boolean): Promise<boolean> {
  const prepared = this.prepared; if (!prepared || !current()) { return false; }
  const reviewCurrent = () => current() && prepared === this.prepared;
  const workspaceMatches = () => canonicalSha256(prepared.workspaces) === canonicalSha256([...this.workspaceIds()].sort());
  if (!workspaceMatches()) { throw new AssessmentStartBlocked('workspace_changed'); }
  const accepted = await this.confirm(workflowConsentNotice(prepared.policy, prepared.auth.connection.codingSessionId,
   new URL(prepared.auth.connection.uploadEndpoint).hostname, prepared.workspaces.length), reviewCurrent, prepared.policy.providers.length > 0);
  if (!accepted || !reviewCurrent()) { return false; }
  if (!workspaceMatches()) { throw new AssessmentStartBlocked('workspace_changed'); }
  if (accepted === 'workspace_only') { prepared.policy = { ...prepared.policy, providers: [] }; }
  prepared.approved = true; return true;
 }
 async start(auth: AssessmentAuthentication, id: string, signal: AbortSignal): Promise<AssessmentServerStatus> {
  const prepared = this.prepared; const generation = this.generation;
  if (!prepared?.approved || canonicalSha256(auth) !== canonicalSha256(prepared.auth)
   || canonicalSha256(prepared.workspaces) !== canonicalSha256([...this.workspaceIds()].sort())) { throw new AssessmentApiError('consent_required'); }
  prepared.recordingId = id;
  const bundle = createWorkflowBundle(id, prepared.policy, prepared.workspaces);
  if (!validWorkflowStartBundle(bundle)) { throw new AssessmentApiError('protocol'); }
  const ledger: Ledger = { credentialDigest: this.digest(auth), bundle, policy: prepared.policy, locallyRevoked: false };
  await this.save(auth, id, ledger); // Intent before network; never log or persist credentials.
  if (generation !== this.generation || signal.aborted) { throw new AssessmentApiError('cancelled'); }
  const requestedAt = process.hrtime.bigint(); const result = await this.client.start(auth, bundle, signal);
  await this.persist(auth, result, ledger.policy);
  if (result.state !== 'active' || generation !== this.generation || signal.aborted) { throw new AssessmentApiError('consent_required'); }
  await this.confirmReceipts(result, requestedAt);
  if (generation !== this.generation || signal.aborted) { throw new AssessmentApiError('cancelled'); }
  this.live = { auth, recordingId: id, ledger, confirmedAt: requestedAt }; this.notice('ready');
  return result.status;
 }
 async recover(auth: AssessmentAuthentication, ids: readonly string[], signal: AbortSignal): Promise<{ permissionsWithdrawn: boolean }> {
  let permissionsWithdrawn = false;
  const lastRecordingId = ids.at(-1);
  for (const id of ids) {
   const ledger = await this.load(auth, id); if (!ledger) { continue; }
   const result = await this.client.recover(auth, ledger.bundle, signal);
   await this.persist(auth, result, ledger.policy); // Stored receipts do NOT restore live capture permission.
   if (id === lastRecordingId) {
    permissionsWithdrawn = ledger.locallyRevoked || (await this.queue.getEvidenceConsent(id))?.locallyRevoked === true
     || result.upload.receipt?.state === 'revoked' || !!result.processing.receipt?.revoked_at
     || result.confirmations.some(scope => scope.receipt?.state === 'revoked');
   }
  }
  return { permissionsWithdrawn };
 }
 hasApprovedAiProviders(id: string | undefined): boolean {
  return !!id && this.live?.recordingId === id && this.live.ledger.bundle.intent.providers.length > 0;
 }
 permits(id: string | undefined, provider: WorkflowProvider): boolean {
  return !!id && !!this.live && this.live.recordingId === id && this.recording.isRecording && this.recording.sessionId === id
   && !this.live.ledger.locallyRevoked && this.live.ledger.bundle.intent.providers.includes(provider)
   && Number(this.nowNs() - this.live.confirmedAt) / 1000000 < AUTHORIZATION_FRESHNESS_MS
   && canonicalSha256([...this.workspaceIds()].sort()) === canonicalSha256(this.live.ledger.bundle.intent.approved_workspace_ids);
 }
 enroll(provider: 'codex' | 'claude', sourceId: string, workspaceId: string): Promise<string> { return this.enrollSource(provider, sourceId, workspaceId); }
 async supportsNative(source: NativeProvider = 'codex'): Promise<boolean> {
  const live = this.live;
  if (!live || !this.permits(live.recordingId, source)) { return false; }
  const capability = await this.client.sessionCapabilities(live.auth, AbortSignal.timeout(10000), source !== 'codex');
  return !!capability?.modes.native_confirmed.includes(source) && this.live === live && this.permits(live.recordingId, source);
 }
 async enrollNative(identity: NativeSessionIdentity, confirm: (notice: string) => Promise<boolean>, source: NativeProvider = 'codex'): Promise<string | undefined> {
  const live = this.live; const generation = this.generation;
  if (!live || !live.ledger.bundle.intent.approved_workspace_ids.includes(identity.workspaceId) || !await this.supportsNative(source)) { throw new AssessmentApiError('unavailable'); }
  if (this.live !== live || generation !== this.generation) { throw new AssessmentApiError('cancelled'); }
  const policy = live.ledger.policy.processor_policy;
  const provider = DISCLOSURE_SOURCE_LABELS[source];
  const activity = source === 'codex' ? 'prompts, visible replies and tool activity' : 'prompts and visible replies';
  const accepted = await confirm(`Connect only this verified native ${provider} assessment session (ending ${identity.sourceSessionId.slice(-8)}, created ${identity.createdAt})? `
   + 'Confirm that this exact conversation belongs to your current assessment workspace. Only activity appended after authorization will be captured; previous history, unrelated chats and private reasoning are excluded. '
   + `This separately approves local capture of ${activity}, scoped uploads to ${new URL(live.auth.connection.apiOrigin).hostname}, recruiter review, and external assessment evaluation by ${policy.processor.name} (${policy.processor_scope.model}) for this one session. `
   + `Reports are retained for ${policy.terms.report_retention_days} days. Disclosure withdrawal is prospective; processing withdrawal blocks undispatched work and does not delete already processed data. Declining makes no grant.`);
  if (!accepted) { return undefined; }
  if (this.live !== live || generation !== this.generation || !this.permits(live.recordingId, source)) { throw new AssessmentApiError('cancelled'); }
  return this.enrollSource(source, identity.sourceSessionId, identity.workspaceId, { ...identity, provider: source });
 }
 private enrollSource(provider: WorkflowProvider, sourceId: string, workspaceId: string, native?: NativeSessionIdentity & { provider: NativeProvider }): Promise<string> {
  const live = this.live; const generation = this.generation;
  const active = () => !!live && this.live === live && generation === this.generation && this.recording.sessionId === live.recordingId;
  const current = () => active() && this.permits(live?.recordingId, provider);
  const operation = this.pending.then(async () => {
   if (!live || !current() || !live.ledger.bundle.intent.approved_workspace_ids.includes(workspaceId)) { throw new AssessmentApiError('consent_required'); }
   const parent = await this.client.recover(live.auth, live.ledger.bundle, AbortSignal.timeout(10000));
   if (parent.state !== 'active' || !current()) { throw new AssessmentApiError('consent_required'); }
   const common = { local_recording_session_id: live.recordingId, upload_consent_id: parent.upload.receipt!.consent_id,
    categories: workflowSourceCategories(provider), approved_workspace_ids: [workspaceId], approved_source_sessions: [{ source: provider, source_session_id: sourceId }] };
   const policy = live.ledger.policy.processor_policy;
   let bundle: WorkflowSourceBundle = { intent: { workflow_consent_id: live.ledger.bundle.intent.request_id, request_id: randomUUID(), source: provider, source_session_id: sourceId, workspace_id: workspaceId },
    disclosure: { ...common, request_id: randomUUID(), approval_action: 'approve_recruiter_disclosure', consent_version: 'assessment-disclosure.v1', audience: 'job_owning_recruiter', purpose: 'assessment_review' },
    processing: { ...common, request_id: randomUUID(), approval_action: 'approve_assessment_ai_processing', consent_version: 'assessment-ai-processing.v2', purpose: 'assessment_performance_evaluation',
     external_processing_permitted: true, retention_policy_version: 'assessment-report-retention.v1', processor_scope: policy.processor_scope, processing_policy_digest: policy.policy_digest } };
   // Preserve unresolved source intent, too. A lost response never authorizes capture.
   if (native) {
    const next: NativeSourceBundle = { ...bundle, intent: { ...bundle.intent, source: native.provider, authorization_version: nativeSessionVersion(native.provider), connection_mode: 'native_confirmed' as const,
     approval_action: 'approve_native_assessment_session' as const, source_identity: { source_file_reference: native.sourceFileReference, created_at: native.createdAt }, identity_digest: '' } };
    next.intent.identity_digest = nativeIdentityDigest(live.auth.connection.codingSessionId, next); bundle = next;
   }
   const key = this.key(live.auth, live.recordingId) + (native ? `.native.${native.provider}.` : '.source.') + sourceId;
   const prior = await this.secrets.get(key);
   if (!current()) { throw new AssessmentApiError('cancelled'); }
   if (prior) {
    if (Buffer.byteLength(prior) > 16384) { throw new AssessmentApiError('storage'); }
    const saved = JSON.parse(prior) as WorkflowSourceBundle;
    if (!(native ? validNativeSourceBundle(saved) : validWorkflowSourceBundle(saved)) || saved.intent.source !== provider || saved.intent.source_session_id !== sourceId
     || saved.intent.workspace_id !== workspaceId || saved.intent.workflow_consent_id !== live.ledger.bundle.intent.request_id
     || saved.disclosure.local_recording_session_id !== live.recordingId || saved.disclosure.upload_consent_id !== parent.upload.receipt!.consent_id
     || saved.processing.processing_policy_digest !== policy.policy_digest
     || native && (!validNativeSourceBundle(saved) || canonicalSha256(saved.intent.source_identity) !== canonicalSha256({ source_file_reference: native.sourceFileReference, created_at: native.createdAt })
      || nativeIdentityDigest(live.auth.connection.codingSessionId, saved) !== saved.intent.identity_digest)) { throw new AssessmentApiError('storage'); }
    bundle = saved;
   } else { await this.secrets.store(key, JSON.stringify(bundle)); }
   if (!current()) { throw new AssessmentApiError('cancelled'); }
   const requestedAt = process.hrtime.bigint(); const result = native ? await this.client.enrollNative(live.auth, bundle as NativeSourceBundle, AbortSignal.timeout(10000)) : await this.client.enroll(live.auth, bundle, AbortSignal.timeout(10000));
   await this.persist(live.auth, result, live.ledger.policy);
   if (result.state !== 'active' || !active()) { throw new AssessmentApiError('consent_required'); }
   await this.confirmReceipts(result, requestedAt);
   if (!active()) { throw new AssessmentApiError('cancelled'); }
   live.confirmedAt = requestedAt; this.notice('source_ready');
   return [result.disclosure.receipt!.consented_at, result.processing.receipt!.consented_at].sort().at(-1)!;
  });
  this.pending = operation.catch(() => { if (active()) { this.notice('source_blocked'); } }); return operation;
 }
 async revoke(auth: AssessmentAuthentication, id: string): Promise<void> {
  const ledger = await this.load(auth, id); if (!ledger) { throw new AssessmentApiError('consent_required'); }
  this.clear(); if (this.recording.sessionId === id) { this.recording.stop(); }
  await this.queue.suspendDisclosureCapture(id, undefined, true);
  ledger.locallyRevoked = true; await this.save(auth, id, ledger);
  const result = await this.client.revoke(auth, ledger.bundle, AbortSignal.timeout(10000)); await this.persist(auth, result, ledger.policy); this.notice('withdrawn');
 }
 private schedule(): void { clearTimeout(this.timer); if (this.live) { this.timer = setTimeout(() => { void this.refresh(); }, 1000); this.timer.unref?.(); } }
 private refresh(): Promise<void> {
  const work = this.pending.then(() => this.refreshNow()); this.pending = work.catch(() => {}); return work;
 }
 private async refreshNow(): Promise<void> {
  const live = this.live; if (!live || !this.recording.isRecording) { return; }
  const generation = this.generation;
  const startedAt = this.nowNs(); const previousConfirmation = live.confirmedAt;
  const remaining = () => Math.floor(AUTHORIZATION_FRESHNESS_MS - Number(this.nowNs() - previousConfirmation) / 1000000);
  let requestedAt = startedAt; let signal: AbortSignal | undefined;
  let stage: WorkflowRefreshFailure['stage'] = 'request';
  const diagnose = (reason: WorkflowRefreshFailure['reason']) => {
   try { this.onRefreshFailure({ stage, reason, elapsedMs: Math.max(0, Math.min(600000, Math.round(Number(this.nowNs() - startedAt) / 1000000))) }, live.recordingId); }
   catch { /* Diagnostic callbacks cannot prevent capture from stopping. */ }
  };
  try {
   let result: WorkflowReceipts | undefined;
   for (let attempt = 0; attempt < 2; attempt++) {
    if (remaining() <= 0) { throw new AssessmentApiError('cancelled'); }
    requestedAt = this.nowNs(); signal = AbortSignal.timeout(Math.min(2500, remaining()));
    try {
     result = await this.client.recover(live.auth, live.ledger.bundle, signal);
     if (signal.aborted || remaining() <= 0) { throw new AssessmentApiError('cancelled'); }
     break;
    } catch (error) {
     // Retry only an aborted transient request, before the ORIGINAL confirmation
     // expires. An explicit denial/protocol error never receives a grace period.
     if (attempt === 0 && signal.aborted && error instanceof AssessmentApiError && ['cancelled', 'unavailable'].includes(error.code)
      && generation === this.generation && this.recording.isRecording && remaining() > 0) { continue; }
     throw error;
    }
   }
   if (generation !== this.generation) { return; }
   stage = 'authorization';
   if (!result || result.state !== 'active') {
    throw new AssessmentApiError(result?.status.state === 'expired' ? 'session_ended' : 'consent_required');
   }
   stage = 'local_confirmation';
   await this.confirmReceipts(result, requestedAt);
   if (generation !== this.generation) { return; }
   if (remaining() <= 0) { throw new AssessmentApiError('cancelled'); }
   live.confirmedAt = requestedAt;
  } catch (error) { if (generation === this.generation) {
   const reasons: WorkflowRefreshFailure['reason'][] = ['authentication', 'protocol', 'rejected', 'cancelled', 'unavailable', 'storage', 'consent_required', 'session_ended'];
   const reason = error instanceof AssessmentApiError && reasons.includes(error.code as WorkflowRefreshFailure['reason'])
    ? error.code as WorkflowRefreshFailure['reason'] : stage === 'local_confirmation' ? 'storage' : 'unavailable';
   const timedOut = (reason === 'cancelled' || reason === 'unavailable') && (remaining() <= 0 || stage === 'request' && signal?.aborted);
   diagnose(timedOut ? 'timeout' : reason);
   this.clear();
   try { await this.queue.suspendDisclosureCapture(live.recordingId); }
   catch { stage = 'local_suspension'; diagnose('storage'); }
   finally { if (this.recording.sessionId === live.recordingId) { this.recording.stop(); this.notice('unavailable'); } }
  } }
  finally { if (generation === this.generation) { this.schedule(); } }
 }
 private async confirmReceipts(result: WorkflowReceipts, requestedAt: bigint): Promise<void> {
  for (const state of result.confirmations) { await this.queue.confirmDisclosureConsent({ state, requestedAt }); }
 }
 private async persist(auth: AssessmentAuthentication, result: WorkflowReceipts, policy: WorkflowPolicy): Promise<void> {
  const previous = await this.queue.getEvidenceConsent(result.upload.request.local_recording_session_id);
  await this.queue.setEvidenceConsent({ ...result.upload, captureClosed: result.upload.captureClosed || !!previous?.captureClosed,
   locallyRevoked: result.upload.locallyRevoked || !!previous?.locallyRevoked,
   ...(previous?.pendingAction && previous.pendingAction !== 'register' ? { pendingAction: previous.pendingAction } : {}) });
  for (const state of result.confirmations) { await this.queue.setDisclosureConsent(state); }
  await this.recordProcessing(auth, { ...result.processing, policy: policy.processor_policy });
 }
 async flush(): Promise<void> { await this.pending; }
 get scopedRecordingId(): string | undefined { return this.live?.recordingId; }
 private clear(): void { ++this.generation; this.prepared = undefined; this.live = undefined; clearTimeout(this.timer); }
 private digest(auth: AssessmentAuthentication): string { return createHash('sha256').update(auth.credential).digest('hex'); }
 private key(auth: AssessmentAuthentication, id: string): string { return 'ai-developer-tracker.workflow.v1.' + assessmentArchiveKey(auth.connection) + '.' + id; }
 private async save(auth: AssessmentAuthentication, id: string, ledger: Ledger): Promise<void> { try { await this.secrets.store(this.key(auth, id), JSON.stringify(ledger)); } catch { throw new AssessmentApiError('storage'); } }
 private async load(auth: AssessmentAuthentication, id: string): Promise<Ledger | undefined> {
  try {
   const json = await this.secrets.get(this.key(auth, id)); if (!json) { return undefined; }
   if (Buffer.byteLength(json) > 32768) { throw new Error(); } const ledger = JSON.parse(json) as Ledger;
   if (!validWorkflowStartBundle(ledger.bundle) || !validWorkflowPolicy(ledger.policy, auth.connection.codingSessionId)
    || ledger.bundle.intent.processing_policy_digest !== ledger.policy.processor_policy.policy_digest
    || ledger.bundle.intent.providers.some(provider => !ledger.policy.providers.includes(provider))
    || ledger.bundle.intent.local_recording_session_id !== id || ledger.credentialDigest !== this.digest(auth) || typeof ledger.locallyRevoked !== 'boolean') { throw new Error(); }
   return ledger;
  } catch { throw new AssessmentApiError('storage'); }
 }
 dispose(): void { this.clear(); this.listener.dispose(); this.client.dispose(); }
}
