import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile, appendFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { canonicalSha256 } from '../canonicalJson';
import { RecordingController } from '../recording';
import { AssessmentController } from '../assessmentController';
import { AssessmentConnectionStore } from '../assessmentStorage';
import { AssessmentWorkflowConsent, createWorkflowBundle, type WorkflowRefreshFailure } from '../assessmentWorkflowConsent';
import { RailsWorkflowConsentClient } from '../railsWorkflowConsentClient';
import { validWorkflowStartBundle, validWorkflowSourceBundle, type WorkflowPolicy, type WorkflowProvider } from '../assessmentWorkflowContract';
import { validNativeSourceBundle, nativeIdentityDigest, NATIVE_SESSION_VERSION, NATIVE_IDE_SESSION_VERSION, type NativeIdeProvider } from '../assessmentNativeSession';
import { PROCESSING_DISPATCH_LIMITATIONS } from '../processorPolicy';
import { NativeCodexCapture } from '../nativeCodexCapture';
import { EventPersistence } from '../eventPersistence';
import { createFileEvent, createCodexEvent } from '../eventSchema';
import { openTestWorkerQueue } from './queueTestKeys';
import type { AsyncLocalEventQueue } from '../asyncLocalEventQueue';
import type { AssessmentApiClient, AssessmentAuthentication, AssessmentServerStatus } from '../assessmentApiClient';
import { AssessmentApiError } from '../assessmentApiClient';
import { AssessmentProcessingConsent } from '../assessmentProcessingConsent';
import type { UploadTransport } from '../httpsEventTransport';
import type { DisclosureRequest } from '../assessmentDisclosure';
import type { ProcessingRequest } from '../processingConsent';
import type { WorkflowStartBundle, WorkflowSourceBundle } from '../assessmentWorkflowContract';

const W = 'a'.repeat(64); const START = '2030-01-01T10:00:00.000Z'; const END = '2030-01-01T11:00:00.000Z';
const origin = 'https://assessment.invalid';
function policy(): WorkflowPolicy {
 const body = { version: 'assessment-processor-policy.v1' as const, available: true as const, purpose: 'assessment_performance_evaluation' as const,
  consent_version: 'assessment-ai-processing.v2' as const, retention_policy_version: 'assessment-report-retention.v1' as const,
  processor: { id: 'synthetic', name: 'Synthetic Processor', description: 'Synthetic only', external: true as const },
  processor_scope: { backend: 'direct' as const, provider: 'openai_compatible' as const, model: 'synthetic-model', origin: 'https://synthetic.invalid', configuration_digest: 'b'.repeat(64) },
  categories: ['ai_interactions', 'code_changes', 'tool_activity'], evaluation_enabled: true,
  terms: { provider_data_policy: 'operator_approved_no_training' as const, withdrawal: 'blocks_undispatched_requests' as const,
   reports_after_withdrawal: 'retain_until_expiry' as const, report_retention_days: 30, prepared_input_persistence: 'none' as const, prospective_only: true as const } };
 return { consent_version: 'assessment-workflow.v1', source_mode: 'extension_launched_only', providers: ['claude','codex'],
  processor_policy: { ...body, policy_digest: canonicalSha256(body), coding_session_id: '42', server_time: START } };
}

suite('Explicit workflow consent integration', () => {
 let root: string; let queue: AsyncLocalEventQueue; let recording: RecordingController; let workflow: AssessmentWorkflowConsent;
 let controller: AssessmentController; let writer: EventPersistence; let auth: AssessmentAuthentication;
 let store: AssessmentConnectionStore; let api: AssessmentApiClient;
 let secrets: Map<string,string>; let memory: Map<string,unknown>; let status: AssessmentServerStatus;
 let accepted: boolean | 'workspace_only'; let dialogs: number; let oldUploadDialogs: number; let requests: string[]; let fail: string | undefined;
 let initial: WorkflowStartBundle | undefined; let uploadId: string; let revoked: boolean; let windowsClosed: boolean;
 let disclosures: { request: DisclosureRequest; receipt: Record<string,unknown> }[];
 let processing: Map<string,{ request: ProcessingRequest; receipt: Record<string,unknown> }>;
 let workspaceIds: string[]; let mutation: ((value: unknown) => unknown) | undefined;
 let availableProviders: WorkflowProvider[]; let consentNotice: string | undefined;
 let nativeIde: NativeIdeProvider[]; let ideCapability: boolean;
 let nativeSupported: boolean; let nativeSources: { sourceSessionId: string; workspaceId: string }[];
 let refreshFailures: WorkflowRefreshFailure[]; let refreshHttpStatus: number | undefined; let diagnosticThrows: boolean;
 let processingLedger: AssessmentProcessingConsent;
 let refreshClock: (() => bigint) | undefined;
 let onRefreshRequest: (() => void | Promise<void>) | undefined;
 const json = (data: unknown) => ({ status: 200, headers: {}, contentType: 'application/json', body: JSON.stringify({ data: mutation ? mutation(data) : data }) });
 function response(bundle: WorkflowStartBundle | WorkflowSourceBundle) {
  const localId = 'upload' in bundle ? bundle.intent.local_recording_session_id : bundle.disclosure.local_recording_session_id;
  const d = disclosures.find(d => d.request.request_id === bundle.disclosure.request_id)!;
  const p = processing.get(bundle.processing.request_id)!;
  return { consent_version: 'assessment-workflow.v1', workflow_consent_id: initial!.intent.request_id, coding_session_id: '42',
   state: revoked || windowsClosed ? 'blocked' : 'active', server_time: START, request: bundle,
   status: { coding_session_id: '42', state: 'active', server_time: START, local_recording_session_ids: status.localRecordingSessionIds, started_at: START, deadline: END },
   upload: { request: initial!.upload, receipt: { consent_id: uploadId, local_recording_session_id: localId, consent_version: 'assessment-evidence.v1', scope: 'assessment_evidence',
    approved_workspace_ids: initial!.upload.approved_workspace_ids, event_types: initial!.upload.event_types, destination_origin: origin, consented_at: START,
    expires_at: END, server_time: START, state: revoked ? 'revoked' : windowsClosed ? 'stopped' : 'active', ...(revoked ? { revoked_at: START } : {}),
    evidence_window: { starts_at: START, ends_at: windowsClosed ? START : END, ...(windowsClosed ? { stopped_at: START } : {}) }, upload_authorized: false, privacy_authorization: 'unverified' } },
   disclosure: d, processing: p, confirmations: disclosures.filter(item => item.request.local_recording_session_id === localId) };
 }
 function addScopes(bundle: WorkflowStartBundle | WorkflowSourceBundle) {
  const resolve = (purpose: 'disclosure' | 'processing') => {
   const r = { ...bundle[purpose] } as unknown as Record<string,unknown>; delete r.upload_request_id; r.upload_consent_id = uploadId; return r;
  };
  const d = resolve('disclosure') as unknown as DisclosureRequest;
  if (!disclosures.some(s => s.request.request_id === d.request_id)) {
   const { request_id, approval_action, ...scope } = d; void request_id; void approval_action;
   disclosures.push({ request: d, receipt: { ...scope, consent_id: randomUUID(), consented_at: START, expires_at: END, revoked_at: null, server_time: START,
    state: 'active', upload_scope_state: 'active', raw_disclosure_enabled: false, event_authorization: 'capture_approval_contract_required' } });
  }
  const p = resolve('processing') as unknown as ProcessingRequest;
  if (!processing.has(p.request_id)) {
   const { request_id, approval_action, ...scope } = p; void request_id; void approval_action;
   processing.set(p.request_id, { request: p, receipt: { ...scope, consent_id: randomUUID(), consented_at: START, capture_until: END,
    expires_at: '2030-01-02T10:00:00.000Z', revoked_at: null, external_processing_enabled: false, limitations: PROCESSING_DISPATCH_LIMITATIONS, state: 'preparation_only' } });
  }
 }
 const transport: UploadTransport = { send: async request => {
  assert.equal(request.endpoint.origin, origin); assert.equal(request.token, auth.credential);
  const path = request.endpoint.pathname.endsWith('/session_capabilities/v2') ? 'session_capabilities/v2' : request.endpoint.pathname.split('/').at(-1)!;
  requests.push(path);
  if (path === 'status') { await onRefreshRequest?.(); }
  if (path === 'status' && refreshHttpStatus) { return { status: refreshHttpStatus, headers: {}, contentType: 'application/json', body: '{"error":"Synthetic denial"}' }; }
  if (path === fail) { throw new Error('Synthetic network failure'); }
  const body = request.body ? JSON.parse(request.body) : {};
  if (path === 'policy') { assert.equal(request.method, 'GET'); return json(policy()); }
  if (path.startsWith('session_capabilities')) {
   const v2 = path === 'session_capabilities/v2';
   return (v2 ? ideCapability : nativeSupported) ? json({ authorization_version: v2 ? NATIVE_IDE_SESSION_VERSION : NATIVE_SESSION_VERSION,
    coding_session_id: '42', server_time: START, modes: { extension_launched: ['codex','claude'], native_confirmed: v2 ? ['codex', 'cursor', 'copilot'] : ['codex'] },
    requires_explicit_confirmation: true, prospective_only: true })
    : { status: 404, headers: {}, contentType: 'application/json', body: '{"error":"Unavailable"}' };
  }
  if (path === 'start') {
   assert.ok(validWorkflowStartBundle(body)); initial = body; addScopes(body); status = { ...status, state: 'active', startedAt: START, deadline: END, localRecordingSessionIds: [...status.localRecordingSessionIds, body.intent.local_recording_session_id] };
   return json(response(body));
  }
  if (path === 'sources') { assert.ok(validWorkflowSourceBundle(body)); addScopes(body); return json(response(body)); }
  if (path === 'native_sources') { assert.ok(validNativeSourceBundle(body)); assert.equal(nativeIdentityDigest('42', body), body.intent.identity_digest); addScopes(body);
   return json({ authorization_version: body.intent.authorization_version, connection_mode: 'native_confirmed', identity_digest: body.intent.identity_digest, authorization: response(body) }); }
  if (path === 'status') { assert.deepEqual(body, { workflow_consent_id: initial!.intent.request_id }); return json(response(initial!)); }
  if (request.method === 'DELETE') {
   revoked = true; for (const d of disclosures) { d.receipt.state = 'revoked'; d.receipt.revoked_at = START; d.receipt.upload_scope_state = 'revoked'; }
   for (const p of processing.values()) { p.receipt.state = 'revoked'; p.receipt.revoked_at = START; } return json(response(initial!));
  }
  throw new Error('Unexpected synthetic route');
 } };
 setup(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-'))); queue = await openTestWorkerQueue({ scheme: 'file', fsPath: root }, []);
  secrets = new Map(); memory = new Map(); accepted = true; dialogs = 0; oldUploadDialogs = 0; requests = []; initial = undefined;
  uploadId = randomUUID(); revoked = false; windowsClosed = false; disclosures = []; processing = new Map(); workspaceIds = [W]; mutation = undefined; fail = undefined; nativeSupported = false; nativeSources = [];
  availableProviders = ['claude', 'codex']; consentNotice = undefined; nativeIde = []; ideCapability = false;
  refreshFailures = []; refreshHttpStatus = undefined; diagnosticThrows = false;
  refreshClock = undefined; onRefreshRequest = undefined;
  auth = { connection: { mode: 'rails', apiOrigin: origin, codingSessionId: '42', uploadEndpoint: origin + '/api/v2/coding_session/extension/events', credentialExpiresAt: '2030-01-01T12:00:00.000Z' }, credential: 'adt_ext_' + 'a'.repeat(43) };
  status = { codingSessionId: '42', state: 'paired', serverTime: START, localRecordingSessionIds: [] };
  recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} }, current => workflow.confirmRecording(current));
  writer = new EventPersistence(queue, { write: async () => {}, flush: async () => {} });
  writer.attachRecording(recording, () => ({ approvedWorkspaceIds: [W], confirmedCodexSessions: nativeSources, codexContentConsent: nativeSources.length > 0 }));
  processingLedger = new AssessmentProcessingConsent({ get: async key => secrets.get(key), store: async (key,value) => { secrets.set(key,value); } }, queue,
   { send: async () => { throw new Error('Workflow receipts must not issue independent consent requests'); } }, () => []);
  workflow = new AssessmentWorkflowConsent(recording, queue, { get: async key => secrets.get(key), store: async (key,value) => { secrets.set(key,value); } },
   new RailsWorkflowConsentClient(transport), () => workspaceIds, async notice => { dialogs++; consentNotice = notice; assert.ok(notice.includes('Synthetic Processor')); return accepted; },
   (identity, state) => processingLedger.acceptWorkflowReceipt({ auth: identity, localSessionIds: controller.associatedRecordingSessionIds,
    currentRecording: state.request.local_recording_session_id, current: () => controller.isAssociatedSession(state.request.local_recording_session_id) && !controller.view.archiving }, state),
   undefined, async () => [...availableProviders], (diagnostic, id) => {
    controller.reportCaptureInterruption(id, diagnostic.reason);
    refreshFailures.push(diagnostic);
    if (diagnosticThrows) { throw new Error('Synthetic diagnostic failure'); }
   },
   () => refreshClock ? refreshClock() : process.hrtime.bigint(), () => nativeIde);
  api = { mode: 'rails', pair: async () => ({ ...auth, status }), getStatus: async () => status,
   startOrResume: async () => { throw new Error('Legacy start must not be called'); }, submit: async () => { throw new Error('Not a finalization test'); } };
  store = new AssessmentConnectionStore({ get: <T>(key: string, fallback?: T) => (memory.get(key) ?? fallback) as T,
   update: async (key,value) => { memory.set(key, structuredClone(value)); } }, { get: async key => secrets.get(key), store: async (key,value) => { secrets.set(key,value); } });
  controller = new AssessmentController(api, store, recording, { flushStopped: async id => { await writer.flush(); await writer.completeSession(id); },
   getStatus: ids => queue.getSessionEvidenceStatus(ids), disableDevelopmentUploads: async () => {} }, async () => { oldUploadDialogs++; return true; }, () => {}, 2000, undefined, undefined, () => {}, workflow);
  await controller.initialize(); await controller.pair('SYNTHETIC-PAIR');
 });
 teardown(async () => { await controller.dispose(); workflow.dispose(); recording.dispose(); await writer.close(); await queue.close(); await rm(root, { recursive: true, force: true }); });
 test('one explicit notice starts after all independent server receipts and persists protocol-2 code approvals', async () => {
  await controller.start(); assert.equal(controller.view.state, 'active', JSON.stringify(controller.view)); assert.equal(dialogs, 1); assert.equal(oldUploadDialogs, 0);
  assert.deepEqual(requests, ['policy','start']);
  assert.equal(workflow.hasApprovedAiProviders(recording.sessionId), true);
  const event = createFileEvent({ sessionId: recording.sessionId!, source: 'vscode', workspaceId: W, eventType: 'file.modified', timestamp: new Date(START), payload: { relativePath: 'src/synthetic.ts' } });
  await writer.write(event);
  const proof = await queue.getAssessmentUploadContext(event, { codingSessionId: '42', origin, consentReceiptId: uploadId, serverTime: START });
  assert.equal(proof?.assessmentEventApproval?.approvalProtocolVersion, 2);
  assert.ok(await queue.getPendingCount());
  assert.equal([...secrets.values()].some(s => s.includes(auth.credential) && s.startsWith('{')), false);
 });
 test('starts with the four-provider Rails policy using only the available supported provider', async () => {
  availableProviders = ['claude'];
  mutation = value => value && typeof value === 'object' && 'providers' in value
   ? { ...value, providers: ['claude', 'codex', 'cursor', 'copilot'] } : value;

  await controller.start();

  assert.equal(controller.view.state, 'active', JSON.stringify(controller.view));
  assert.deepEqual(requests, ['policy', 'session_capabilities', 'start']);
  assert.deepEqual(initial?.intent.providers, ['claude']);
  assert.match(consentNotice ?? '', /AI providers ready for setup: Claude Code/);
  assert.doesNotMatch(consentNotice ?? '', /cursor|copilot/i);
 });
 test('enrolls only the current supported IDE chat after a separate v2 confirmation', async () => {
  availableProviders = [];
  nativeIde = ['cursor'];
  ideCapability = true;
  mutation = value => value && typeof value === 'object' && 'providers' in value
   ? { ...value, providers: ['cursor', 'copilot'] } : value;
  await controller.start();
  assert.equal(controller.view.state, 'active', JSON.stringify(controller.view));
  assert.deepEqual(requests, ['policy', 'session_capabilities/v2', 'start']);
  assert.deepEqual(initial?.intent.providers, ['cursor']);
  const identity = { workspaceId: W, sourceSessionId: randomUUID(), sourceFileReference: 'cursor-file:' + 'b'.repeat(64), createdAt: START };
  assert.equal(await workflow.enrollNative(identity, async () => false, 'cursor'), undefined);
  assert.ok(!requests.includes('native_sources'));
  assert.equal(await workflow.enrollNative(identity, async notice => {
   assert.match(notice, /verified native Cursor assessment session/);
   assert.match(notice, /recruiter review/);
   return true;
  }, 'cursor'), START);
  assert.equal(requests.filter(path => path === 'native_sources').length, 1);
  assert.deepEqual(disclosures.at(-1)?.request.categories, ['ai_interactions']);
  assert.deepEqual(disclosures.at(-1)?.request.approved_source_sessions, [{ source: 'cursor', source_session_id: identity.sourceSessionId }]);
  assert.deepEqual([...processing.values()].at(-1)?.request.approved_source_sessions, disclosures.at(-1)?.request.approved_source_sessions);
  assert.equal(await workflow.supportsNative('copilot'), false);
 });
 test('preserves native Codex on a server without the IDE capability', async () => {
  availableProviders = [];
  nativeIde = ['copilot'];
  nativeSupported = true;
  await controller.start();
  assert.equal(controller.view.state, 'active', JSON.stringify(controller.view));
  assert.deepEqual(requests, ['policy', 'session_capabilities/v2', 'session_capabilities', 'start']);
  assert.deepEqual(initial?.intent.providers, ['codex']);
 });
 test('realistic independent serialization times still activate recording and encrypted protocol-2 capture', async () => {
  mutation = value => {
   const copy = JSON.parse(JSON.stringify(value));
   if (copy.disclosure) { copy.disclosure.receipt.server_time = new Date(Date.parse(START) + 7).toISOString(); }
   return copy;
  };
  await controller.start(); assert.equal(controller.view.state, 'active', JSON.stringify(controller.view));
  const event = createFileEvent({ sessionId: recording.sessionId!, source: 'vscode', workspaceId: W, eventType: 'file.modified', timestamp: new Date(START), payload: { relativePath: 'synthetic.ts' } });
  await writer.write(event);
  const proof = await queue.getAssessmentUploadContext(event, { codingSessionId: '42', origin, consentReceiptId: uploadId, serverTime: START });
  assert.equal(proof?.assessmentEventApproval?.approvalProtocolVersion, 2);
 });
 test('workspace-only approval skips AI grants even when providers are available', async () => {
  accepted = 'workspace_only';
  await controller.start();
  assert.equal(dialogs, 1);
  assert.match(consentNotice ?? '', /Agree & Start \(Workspace Only\)/);
  assert.equal(controller.view.state, 'active');
  assert.deepEqual(initial?.intent.providers, []);
  assert.deepEqual(initial?.processing.categories, ['code_changes']);
  assert.equal(workflow.hasApprovedAiProviders(recording.sessionId), false);
 });
 test('stop drains the final admitted checkpoint before capture sealing without losing its approval', async () => {
  await controller.start(); const id = recording.sessionId!; recording.stop();
  const event = createFileEvent({ sessionId: id, source: 'vscode', workspaceId: W, eventType: 'file.modified', timestamp: new Date(START), payload: { relativePath: 'final-checkpoint.ts' } });
  await writer.write(event); await writer.flush();
  const proof = await queue.getAssessmentUploadContext(event, { codingSessionId: '42', origin, consentReceiptId: uploadId, serverTime: START });
  assert.equal(proof?.assessmentEventApproval?.approvalProtocolVersion, 2);
  await writer.completeSession(id); await queue.suspendDisclosureCapture(id, undefined, true);
  const count = await queue.getPendingCount(); await assert.rejects(writer.write({ ...event, eventId: randomUUID() }));
  assert.equal(await queue.getPendingCount(), count);
 });
 test('denial sends no start or grant and does not activate recording', async () => {
  accepted = false; await controller.start(); assert.equal(recording.isRecording, false); assert.equal(initial, undefined); assert.deepEqual(requests, ['policy']);
  assert.equal(controller.view.state, 'paired');
 });
 test('starts workspace-only without an AI provider after explicit consent and records uploadable file evidence', async () => {
  availableProviders = [];
  accepted = false;
  await controller.start();
  assert.equal(dialogs, 1);
  assert.match(consentNotice ?? '', /You can start with workspace recording only/);
  assert.match(consentNotice ?? '', /Synthetic Processor/);
  assert.doesNotMatch(consentNotice ?? '', /prospective enrollment|may review permitted AI interactions/);
  assert.equal(recording.isRecording, false);
  assert.equal(initial, undefined);
  assert.equal(controller.view.deadline, undefined);

  accepted = true;
  await controller.start();
  assert.equal(controller.view.state, 'active');
  assert.equal(controller.view.deadline, END);
  const bundle = initial as WorkflowStartBundle | undefined;
  assert.ok(bundle);
  assert.deepEqual(bundle.intent.providers, []);
  assert.deepEqual(bundle.disclosure.approved_source_sessions, []);
  assert.deepEqual(bundle.processing.categories, ['code_changes']);
  assert.ok(bundle.upload.event_types.length && bundle.upload.event_types.every(type => type.startsWith('file.')));
  assert.equal(validWorkflowStartBundle({ ...bundle, upload: { ...bundle.upload, event_types: ['ai.prompt.submitted'] } }), false);
  const id = recording.sessionId!;
  assert.equal(workflow.hasApprovedAiProviders(id), false);
  assert.equal(workflow.permits(id, 'codex'), false);
  await assert.rejects(workflow.enroll('codex', randomUUID(), W));
  assert.deepEqual(requests, ['policy', 'session_capabilities', 'policy', 'session_capabilities', 'start']);
  const event = createFileEvent({ sessionId: id, source: 'vscode', workspaceId: W, eventType: 'file.modified', timestamp: new Date(START), payload: { relativePath: 'workspace-only.ts' } });
  await writer.write(event);
  const proof = await queue.getAssessmentUploadContext(event, { codingSessionId: '42', origin, consentReceiptId: uploadId, serverTime: START });
  assert.equal(proof?.assessmentEventApproval?.approvalProtocolVersion, 2);
 });
 test('source retries reuse the original explicit requests without granting on a lost response', async () => {
  await controller.start(); const sourceId = randomUUID(); fail = 'sources';
  await assert.rejects(workflow.enroll('codex', sourceId, W));
  const before = [...secrets.entries()].find(([key]) => key.endsWith('.source.' + sourceId))!;
  assert.ok(before); assert.equal(disclosures.length, 1); fail = undefined;
  await workflow.enroll('codex', sourceId, W); assert.equal(secrets.get(before[0]), before[1]); assert.equal(disclosures.length, 2);
 });
 test('offline withdrawal stays locally denied and retries after recording has stopped', async () => {
  await controller.start(); const id = recording.sessionId!; fail = 'workflow_consents';
  await assert.rejects(workflow.revoke(auth, id)); assert.equal(recording.isRecording, false); assert.equal(workflow.permits(id, 'codex'), false);
  fail = undefined; await workflow.revoke(auth, id); assert.equal(revoked, true);
 });
 test('refresh authentication denial is distinguished from network failure without clearing evidence or association', async () => {
  await controller.start(); const id = recording.sessionId!;
  const before = await queue.getSessionEvidenceStatus([id]);
  refreshHttpStatus = 401;
  await (workflow as unknown as { refresh(): Promise<void> }).refresh();
  assert.equal(recording.isRecording, false); assert.equal(workflow.permits(id, 'codex'), false);
  assert.equal(controller.isAssociatedSession(id), true);
  assert.equal(controller.view.captureRecovery, 'blocked');
  assert.equal(controller.view.reason, 'authentication');
  assert.deepEqual(await queue.getSessionEvidenceStatus([id]), before);
  assert.equal(refreshFailures[0].stage, 'request'); assert.equal(refreshFailures[0].reason, 'authentication');
  assert.equal(requests.filter(path => path === 'status').length, 1);
  assert.equal(JSON.stringify(refreshFailures).includes(auth.credential), false);
 });
 test('a connection interruption pauses capture until fresh approval and preserves the assessment binding and deadline', async () => {
  await controller.start();
  const previousId = recording.sessionId!;
  const write = (id: string, relativePath: string) => writer.write(createFileEvent({ sessionId: id, source: 'vscode', workspaceId: W,
   eventType: 'file.modified', timestamp: new Date(START), payload: { relativePath } }));
  await write(previousId, 'before-pause.ts');
  refreshHttpStatus = 503;
  await (workflow as unknown as { refresh(): Promise<void> }).refresh();
  assert.equal(recording.isRecording, false);
  assert.equal(controller.view.captureRecovery, 'resume');
  assert.equal(controller.view.submissionRequested, undefined);
  assert.equal(controller.view.reason, 'unavailable');
  assert.equal(workflow.permits(previousId, 'codex'), false);
  await assert.rejects(write(randomUUID(), 'during-pause.ts'));
  assert.equal(await queue.getPendingCount(), 1);

  await controller.start(); // Rails cannot confirm old permissions while offline.
  assert.equal(recording.isRecording, false);
  assert.equal(dialogs, 1);
  refreshHttpStatus = undefined;
  accepted = false;
  await controller.start();
  assert.equal(dialogs, 2);
  assert.equal(recording.isRecording, false);
  assert.equal(controller.view.captureRecovery, 'resume');
  assert.equal(requests.filter(path => path === 'start').length, 1);

  accepted = true;
  await controller.start();
  const nextId = recording.sessionId!;
  assert.equal(controller.view.state, 'active');
  assert.notEqual(nextId, previousId);
  assert.equal(controller.view.deadline, END);
  assert.deepEqual(controller.associatedRecordingSessionIds, [previousId, nextId]);
  await write(nextId, 'after-resume.ts');
  const retained = await queue.getPending(10);
  assert.deepEqual(retained.map(event => 'relativePath' in event.payload ? event.payload.relativePath : undefined), ['before-pause.ts', 'after-resume.ts']);
 });
 test('refresh timeout remains fail closed and reports timeout rather than authentication', async () => {
  await controller.start(); const original = AbortSignal.timeout;
  try {
   AbortSignal.timeout = () => AbortSignal.abort(new DOMException('Synthetic timeout', 'TimeoutError'));
   await (workflow as unknown as { refresh(): Promise<void> }).refresh();
  } finally { AbortSignal.timeout = original; }
  assert.equal(recording.isRecording, false);
  assert.equal(refreshFailures[0].reason, 'timeout'); assert.equal(refreshFailures[0].stage, 'request');
 });
 async function timedRefresh(work: (advance: (ms: number) => void, budgets: number[]) => void) {
  await controller.start();
  const live = (workflow as unknown as { live: { confirmedAt: bigint } }).live;
  let now = live.confirmedAt + 1000000000n; refreshClock = () => now;
  const originalTimeout = AbortSignal.timeout; const originalConfirm = queue.confirmDisclosureConsent; const budgets: number[] = [];
  // Test timing separately from worker monotonic clocks. The response still goes
  // through the real Rails receipt validator; storage admission has its own tests.
  queue.confirmDisclosureConsent = async () => {};
  AbortSignal.timeout = ms => {
   if (ms <= 2500) { budgets.push(ms); if (budgets.length === 1) { return AbortSignal.abort(new DOMException('Synthetic transient timeout', 'TimeoutError')); } }
   return new AbortController().signal;
  };
  try {
   work(ms => { now += BigInt(ms) * 1000000n; }, budgets);
   await (workflow as unknown as { refresh(): Promise<void> }).refresh();
   return budgets;
  } finally { AbortSignal.timeout = originalTimeout; queue.confirmDisclosureConsent = originalConfirm; }
 }
 test('a transient timeout retries within unchanged five-second authorization and keeps recording active', async () => {
  let attempts = 0;
  const budgets = await timedRefresh(advance => { onRefreshRequest = () => { attempts++; advance(attempts === 1 ? 2500 : 100); }; });
  assert.equal(attempts, 2); assert.deepEqual(budgets, [2500, 1500]);
  assert.equal(recording.isRecording, true); assert.equal(workflow.permits(recording.sessionId, 'codex'), true);
  assert.deepEqual(refreshFailures, []);
 });
 test('a successful but late retry cannot revive expired authorization', async () => {
  let attempts = 0;
  await timedRefresh(advance => { onRefreshRequest = () => { attempts++; advance(attempts === 1 ? 2500 : 1500); }; });
  assert.equal(attempts, 2); assert.equal(recording.isRecording, false);
  assert.equal(refreshFailures[0].reason, 'timeout'); assert.equal(workflow.scopedRecordingId, undefined);
 });
 test('an exhausted original window sends no retry and never advances the confirmation time', async () => {
  let attempts = 0;
  await timedRefresh(advance => { onRefreshRequest = () => { attempts++; advance(4000); }; });
  assert.equal(attempts, 1); assert.equal(recording.isRecording, false); assert.equal(refreshFailures[0].reason, 'timeout');
 });
 test('already expired confirmation cannot send a request or restore recording', async () => {
  let attempts = 0;
  await timedRefresh(advance => { advance(4000); onRefreshRequest = () => { attempts++; }; });
  assert.equal(attempts, 0); assert.equal(recording.isRecording, false); assert.equal(refreshFailures[0].reason, 'timeout');
 });
 test('revocation returned by a timeout retry stops capture immediately', async () => {
  let attempts = 0;
  await timedRefresh(advance => { onRefreshRequest = () => { attempts++; advance(attempts === 1 ? 2500 : 100); if (attempts === 2) { revoked = true; } }; });
  assert.equal(attempts, 2); assert.equal(recording.isRecording, false);
  assert.equal(refreshFailures[0].reason, 'consent_required');
 });
 test('stop during a timed-out request prevents another request or late recording activation', async () => {
  let attempts = 0;
  await timedRefresh(advance => { onRefreshRequest = () => { attempts++; advance(2500); recording.stop(); }; });
  assert.equal(attempts, 1); assert.equal(recording.isRecording, false); assert.equal(workflow.scopedRecordingId, undefined);
 });
 test('a protocol-invalid timeout retry never restores capture or retries again', async () => {
  let attempts = 0;
  await timedRefresh(advance => { onRefreshRequest = () => { attempts++; advance(attempts === 1 ? 2500 : 100); if (attempts === 2) { mutation = () => ({ private: 'synthetic-private-body' }); } }; });
  assert.equal(attempts, 2); assert.equal(recording.isRecording, false); assert.equal(refreshFailures[0].reason, 'protocol');
  assert.equal(JSON.stringify(refreshFailures).includes('synthetic-private-body'), false);
 });
 test('blocked consent and malformed refresh responses retain distinct safe reasons', async () => {
  await controller.start(); revoked = true;
  await (workflow as unknown as { refresh(): Promise<void> }).refresh();
  assert.equal(recording.isRecording, false);
  assert.equal(refreshFailures[0].stage, 'authorization'); assert.equal(refreshFailures[0].reason, 'consent_required');
 });
 test('refresh protocol failure stops capture without logging response content', async () => {
  await controller.start(); mutation = () => ({ private: 'dummy-private-content' });
  await (workflow as unknown as { refresh(): Promise<void> }).refresh();
  assert.equal(recording.isRecording, false); assert.equal(refreshFailures[0].reason, 'protocol');
  assert.equal(JSON.stringify(refreshFailures).includes('dummy-private-content'), false);
 });
 test('local confirmation failure stops capture and diagnostics cannot disclose exception text', async () => {
  await controller.start(); const original = queue.confirmDisclosureConsent;
  queue.confirmDisclosureConsent = async () => { throw new Error('dummy-private-confirmation-content'); };
  try { await (workflow as unknown as { refresh(): Promise<void> }).refresh(); }
  finally { queue.confirmDisclosureConsent = original; }
  assert.equal(recording.isRecording, false);
  assert.equal(refreshFailures[0].stage, 'local_confirmation'); assert.equal(refreshFailures[0].reason, 'storage');
  assert.equal(JSON.stringify(refreshFailures).includes('dummy-private-confirmation-content'), false);
 });
 test('failed queue suspension and throwing diagnostics still stop recording', async () => {
  await controller.start(); fail = 'status'; diagnosticThrows = true;
  const original = queue.suspendDisclosureCapture;
  queue.suspendDisclosureCapture = async () => { throw new Error('dummy-private-storage-content'); };
  try { await (workflow as unknown as { refresh(): Promise<void> }).refresh(); }
  finally { queue.suspendDisclosureCapture = original; }
  assert.equal(recording.isRecording, false);
  assert.deepEqual(refreshFailures.map(value => [value.stage, value.reason]), [['request', 'unavailable'], ['local_suspension', 'storage']]);
  assert.equal(JSON.stringify(refreshFailures).includes('dummy-private-storage-content'), false);
 });
 test('missing capability, changed policy or offline preflight fails closed before timer start', async () => {
  fail = 'policy'; await controller.start(); assert.equal(initial, undefined); assert.equal(recording.isRecording, false);
 });
 test('new source scopes are explicit, independent and bound to current workspace/provider', async () => {
  await controller.start(); const sourceId = randomUUID(); await workflow.enroll('codex', sourceId, W);
  assert.equal(disclosures.length, 2); assert.equal(processing.size, 2); assert.equal(workflow.permits(recording.sessionId, 'codex'), true);
  await assert.rejects(workflow.enroll('codex', randomUUID(), 'd'.repeat(64)), AssessmentApiError);
  assert.equal(requests.filter(p => p === 'sources').length, 1);
  const states = await queue.getDisclosureConsents(recording.sessionId!); assert.equal(states.length, 2);
  assert.ok(states.every(s => s.workflowConsentId === initial!.intent.request_id));
 });
 test('native capability does not reinterpret an old grant or issue authorization without exact confirmation', async () => {
  await controller.start(); const identity = { sourceSessionId: randomUUID(), workspaceId: W, sourceFileReference: 'codex-file:' + 'c'.repeat(64), createdAt: START };
  let confirmations = 0;
  await assert.rejects(workflow.enrollNative(identity, async () => { confirmations++; return true; })); assert.equal(confirmations, 0);
  nativeSupported = true; assert.equal(await workflow.enrollNative(identity, async () => { confirmations++; return false; }), undefined);
  assert.equal(confirmations, 1); assert.equal(disclosures.length, 1); assert.equal(requests.includes('native_sources'), false);
 });
 test('a newly confirmed native source receives durable protocol-2 approvals without modifying the parent or prior events', async () => {
  await controller.start(); const parent = structuredClone(initial); nativeSupported = true;
  const sourceId = randomUUID(); const identity = { sourceSessionId: sourceId, workspaceId: W, sourceFileReference: 'codex-file:' + 'c'.repeat(64), createdAt: START };
  const nativeAt = await workflow.enrollNative(identity, async notice => { assert.match(notice, /separately approves/); return true; }); assert.equal(nativeAt, START);
  assert.deepEqual(initial, parent); assert.equal(disclosures.length, 2); assert.equal(processing.size, 2);
  nativeSources = [{ sourceSessionId: sourceId, workspaceId: W }];
  const event = createCodexEvent({ sessionId: recording.sessionId!, workspaceId: W, sourceSessionId: sourceId, eventType: 'ai.prompt.submitted', timestamp: new Date(START),
   payload: { text: 'Synthetic native assessment prompt', sourceRecord: { sourceFileReference: identity.sourceFileReference, recordIndex: 1, generation: 0, byteOffset: 5000, byteLength: 128, recordType: 'event_msg' } } });
  await writer.write(event);
  const proof = await queue.getAssessmentUploadContext(event, { codingSessionId: '42', origin, consentReceiptId: uploadId, serverTime: START });
  assert.equal(proof?.assessmentEventApproval?.approvalProtocolVersion, 2); assert.equal((await queue.getPending(10))[0].eventId, event.eventId);
 });
 test('native authorization retries preserve original explicit requests and never authorize a different identity', async () => {
  await controller.start(); nativeSupported = true;
  const identity = { sourceSessionId: randomUUID(), workspaceId: W, sourceFileReference: 'codex-file:' + 'c'.repeat(64), createdAt: START };
  fail = 'native_sources'; await assert.rejects(workflow.enrollNative(identity, async () => true));
  const entry = [...secrets.entries()].find(([key]) => key.includes('.native.codex.'))!; assert.ok(entry); assert.equal(disclosures.length, 1);
  fail = undefined; await workflow.enrollNative(identity, async () => true); assert.equal(secrets.get(entry[0]), entry[1]);
  await assert.rejects(workflow.enrollNative({ ...identity, sourceFileReference: 'codex-file:' + 'd'.repeat(64) }, async () => true));
  assert.equal(disclosures.length, 2);
 });
 test('native enrollment queued after consent cannot be dispatched for a replacement recording', async () => {
  await controller.start(); const first = recording.sessionId!;
  nativeSupported = true;
  let enter!: () => void; let release!: () => void; let confirm!: () => void;
  const entered = new Promise<void>(done => { enter = done; });
  const held = new Promise<void>(done => { release = done; });
  const confirmed = new Promise<void>(done => { confirm = done; });
  onRefreshRequest = () => { onRefreshRequest = undefined; enter(); return held; };
  const blocking = assert.rejects(workflow.enroll('codex', randomUUID(), W));
  await entered;
  const identity = { sourceSessionId: randomUUID(), workspaceId: W, sourceFileReference: 'codex-file:' + 'd'.repeat(64), createdAt: START };
  const pending = workflow.enrollNative(identity, async () => { confirm(); return true; });
  try {
   await confirmed; await nextTurn();
   recording.stop();
   await controller.start();
   assert.notEqual(recording.sessionId, first);
   assert.equal(controller.view.state, 'active');
   release();
   await assert.rejects(pending, AssessmentApiError);
   await blocking;
   assert.equal(requests.includes('native_sources'), false);
   assert.equal([...secrets.keys()].some(key => key.endsWith(identity.sourceSessionId)), false);
  } finally { release(); await Promise.allSettled([pending, blocking]); }
 });
 test('native reader sends only future sanitized events into encrypted storage with durable protocol-2 approval', async () => {
  nativeSupported = true; await controller.start();
  const workspace = join(root, 'workspace'); const sessions = join(root, 'provider-sessions'); await mkdir(workspace); await mkdir(sessions);
  const id = randomUUID(); const file = join(sessions, id + '.jsonl'); const createdAt = new Date(Date.now() - 10000).toISOString();
  const line = (text: string) => JSON.stringify({ type: 'event_msg', timestamp: START, payload: { type: 'user_message', message: text } }) + '\n';
  await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: workspace, timestamp: createdAt } }) + '\n' + line('PRIVATE old history'));
  const native = new NativeCodexCapture(recording, writer, workflow, () => {});
  try {
   assert.equal(await native.connect(file, sessions, [{ path: workspace, workspaceId: W }], async () => true), true);
   nativeSources = native.getApprovals(recording.sessionId!);
   const secret = 'sk-' + 'x'.repeat(32); await appendFile(file, line('Synthetic new prompt token ' + secret));
   const timeout = Date.now() + 5000;
   while (await queue.getPendingCount() === 0 && Date.now() < timeout) { await new Promise(resolve => setTimeout(resolve, 20)); }
   await native.flush(); await writer.flush();
   const pending = await queue.getPending(10); assert.equal(pending.length, 1);
   const event = pending[0]; assert.equal(event.eventType, 'ai.prompt.submitted');
   assert.equal(JSON.stringify(event).includes(secret), false); assert.equal(JSON.stringify(event).includes('PRIVATE old history'), false);
   const proof = await queue.getAssessmentUploadContext(event, { codingSessionId: '42', origin, consentReceiptId: uploadId, serverTime: START });
   assert.equal(proof?.assessmentEventApproval?.approvalProtocolVersion, 2);
   assert.equal(proof?.assessmentEventApproval?.eventId, event.eventId);
   const states = await queue.getDisclosureConsents(recording.sessionId!);
   recording.stop(); await native.dispose(); await writer.flush();
   await queue.close(); queue = await openTestWorkerQueue({ scheme: 'file', fsPath: root }, []);
   const restored = await queue.getPending(10); assert.deepEqual(restored, pending);
   assert.equal(await queue.getAssessmentUploadContext(event, { codingSessionId: '42', origin, consentReceiptId: uploadId, serverTime: START }), undefined);
   // Simulate a fresh validated server observation, never trust the persisted receipt alone.
   for (const state of states) { await queue.confirmDisclosureConsent({ state, requestedAt: process.hrtime.bigint() }); }
   assert.ok(await queue.getAssessmentUploadContext(event, { codingSessionId: '42', origin, consentReceiptId: uploadId, serverTime: START }));
   assert.equal(native.getApprovals(event.sessionId).length, 0);
  } finally { await native.dispose(); }
 });
 test('native-only capability permits preflight without a CLI but does not create a source grant', async () => {
  nativeSupported = true;
  const nativeOnly = new AssessmentWorkflowConsent(recording, queue, { get: async key => secrets.get(key), store: async (key,value) => { secrets.set(key,value); } },
   new RailsWorkflowConsentClient(transport), () => [W], async () => true, async () => {}, () => {}, async () => []);
  try { await nativeOnly.prepare(auth, AbortSignal.timeout(1000)); assert.equal(initial, undefined); assert.equal(disclosures.length, 0); }
  finally { nativeOnly.dispose(); }
 });
 test('invalid receipts never activate local recording or fabricate approval', async () => {
  mutation = value => { if (value && typeof value === 'object' && 'workflow_consent_id' in value) { return { ...value, workflow_consent_id: randomUUID() }; } return value; };
  await controller.start(); assert.equal(recording.isRecording, false); assert.equal(controller.view.reason, 'protocol');
 });
 test('retry after an uncertain start recovers prior receipts before requesting a fresh recording', async () => {
  mutation = value => value && typeof value === 'object' && 'workflow_consent_id' in value ? { ...value, workflow_consent_id: randomUUID() } : value;
  await controller.start(); assert.equal(recording.isRecording, false); const previous = initial!.intent.local_recording_session_id;
  mutation = undefined; await controller.start(); assert.equal(controller.view.state, 'active', JSON.stringify(controller.view));
  assert.deepEqual(requests, ['policy', 'start', 'status', 'policy', 'start']);
  assert.notEqual(recording.sessionId, previous); assert.equal(controller.view.deadline, END);
 });
 test('resuming with real processing receipts retains both recording scopes and the original deadline', async () => {
  await controller.start(); const first = recording.sessionId!;
  const context = () => ({ auth, localSessionIds: controller.associatedRecordingSessionIds, current: () => true });
  const oldReceipts = await processingLedger.list(context()); assert.equal(oldReceipts.length, 1);
  recording.stop(); await controller.showStatus();
  await controller.start(); const second = recording.sessionId!;
  assert.equal(controller.view.state, 'active', JSON.stringify(controller.view)); assert.notEqual(first, second);
  assert.equal(controller.view.deadline, END);
  assert.deepEqual(controller.associatedRecordingSessionIds, [first, second]);
  const states = await processingLedger.list(context()); assert.equal(states.length, 2);
  assert.deepEqual(states.find(state => state.request.request_id === oldReceipts[0].request.request_id), oldReceipts[0]);
  // Reproduce the original singleton callback's failure; the owner guard stays strict.
  await assert.rejects(processingLedger.list({ ...context(), localSessionIds: [second] }),
   (error: unknown) => error instanceof AssessmentApiError && error.code === 'authentication');
  await assert.rejects(processingLedger.acceptWorkflowReceipt({ ...context(), auth: { ...auth, connection: { ...auth.connection, codingSessionId: '99' } } }, states[0]),
   (error: unknown) => error instanceof AssessmentApiError && error.code === 'authentication');
  assert.deepEqual(await processingLedger.list(context()), states);
  (controller.associatedRecordingSessionIds as string[]).push(randomUUID());
  assert.deepEqual(controller.associatedRecordingSessionIds, [first, second]);
 });
 test('workspace changes after consent prevent start and cross-assessment enrollment', async () => {
  await workflow.prepare(auth, AbortSignal.timeout(1000)); await workflow.confirmRecording(() => true); workspaceIds = ['d'.repeat(64)];
  await assert.rejects(workflow.start(auth, randomUUID(), AbortSignal.timeout(1000)), AssessmentApiError);
  assert.equal(initial, undefined);
 });
 test('withdrawal blocks future capture and source enrollment without deleting evidence', async () => {
  await controller.start(); const id = recording.sessionId!;
  const event = createFileEvent({ sessionId: id, source: 'vscode', workspaceId: W, eventType: 'file.modified', timestamp: new Date(START), payload: { relativePath: 'synthetic.ts' } }); await writer.write(event);
  const before = await queue.getPendingCount(); await workflow.revoke(auth, id);
  assert.equal(recording.isRecording, false); assert.equal(workflow.permits(id, 'codex'), false); assert.equal(await queue.getPendingCount(), before);
  await assert.rejects(workflow.enroll('codex', randomUUID(), W));
  await controller.start();
  assert.equal(controller.view.captureRecovery, 'blocked');
  assert.equal(recording.isRecording, false);
  assert.equal(requests.filter(path => path === 'start').length, 1);
 });
 test('restart recovery loads receipts without restoring live recording or source permission', async () => {
  await controller.start(); const id = recording.sessionId!; recording.stop();
  const fresh = new AssessmentWorkflowConsent(recording, queue, { get: async key => secrets.get(key), store: async (key,value) => { secrets.set(key,value); } },
   new RailsWorkflowConsentClient(transport), () => [W], async () => { throw new Error('No automatic consent'); }, async () => {});
  try { await fresh.recover(auth, [id], AbortSignal.timeout(1000)); assert.equal(recording.isRecording, false); assert.equal(fresh.permits(id, 'codex'), false); }
  finally { fresh.dispose(); }
 });
 test('reload recovers expired workflow receipts and submits pending encrypted evidence without restarting capture', async () => {
  await controller.start();
  const id = recording.sessionId!;
  const event = createFileEvent({ sessionId: id, source: 'vscode', workspaceId: W, eventType: 'file.modified',
   timestamp: new Date(START), payload: { relativePath: 'src/synthetic.ts' } });
  await writer.write(event);
  const binding = { codingSessionId: '42', origin, consentReceiptId: uploadId };
  const approval = (await queue.getAssessmentUploadContext(event, { ...binding, serverTime: START }))?.assessmentEventApproval;
  assert.equal(approval?.approvalProtocolVersion, 2);
  assert.equal(await queue.getPendingCount(), 1);

  await controller.dispose(); workflow.dispose(); recording.dispose(); await writer.close();
  queue = await openTestWorkerQueue({ scheme: 'file', fsPath: root }, []);
  writer = new EventPersistence(queue, { write: async () => {}, flush: async () => {} });
  recording = new RecordingController({ text: '', tooltip: '', command: '', show() {}, dispose() {} },
   async () => { assert.fail('Reload must not request recording consent'); });
  workflow = new AssessmentWorkflowConsent(recording, queue, { get: async key => secrets.get(key), store: async (key,value) => { secrets.set(key,value); } },
   new RailsWorkflowConsentClient(transport), () => [W], async () => { assert.fail('Reload must not start a workflow'); }, async () => {});

  const late = '2030-01-01T11:00:01.000Z';
  status = { ...status, state: 'expired', serverTime: late };
  mutation = value => {
   const recovered = structuredClone(value) as ReturnType<typeof response>;
   recovered.state = 'blocked'; recovered.server_time = late;
   recovered.status = { ...recovered.status, state: 'expired', server_time: late };
   recovered.upload.receipt = { ...recovered.upload.receipt, state: 'expired', server_time: late,
    evidence_window: { starts_at: START, ends_at: END, stopped_at: END } };
   for (const item of [recovered.disclosure, ...recovered.confirmations]) {
    Object.assign(item.receipt, { state: 'expired', upload_scope_state: 'expired', server_time: late });
   }
   return recovered;
  };

  api.submit = async (_auth, request) => {
   assert.equal(request.retainedEventCount, 1);
   assert.deepEqual(request.finalization?.recordings, [{ local_recording_session_id: id, event_count: 1, event_ids_sha256: canonicalSha256([event.eventId]) }]);
   status = { ...status, state: 'submitted', submission: { request_id: request.requestId,
    submitted_at: late, event_count: 1, recording_count: 1, contract_version: 1 } };
   return status;
  };
  controller = new AssessmentController(api, store, recording, {
   flushStopped: async localId => { await writer.flush(); await writer.completeSession(localId); },
   getStatus: ids => queue.getSessionEvidenceStatus(ids), disableDevelopmentUploads: async () => {},
   freezeFinalization: (scope, existingOnly) => queue.freezeFinalization(scope, existingOnly)
  }, async () => true, () => {}, 2000, undefined, {
   disable: async () => {}, enable: async () => {},
   drain: async ids => {
    assert.deepEqual(ids, [id]);
    const target = { ...binding, serverTime: late };
    const [disclosure] = await queue.getAssessmentDisclosureConsents([event], target);
    assert.equal(disclosure?.receipt?.state, 'expired');
    // Delivery rechecks the referenced disclosure receipt before using the immutable proof.
    await queue.confirmDisclosureConsent({ state: disclosure, requestedAt: process.hrtime.bigint() });
    const context = await queue.getAssessmentUploadContext(event, target);
    assert.deepEqual(context?.assessmentEventApproval, approval);
    await queue.markAcknowledged([event.eventId]);
    return true;
   }
  }, () => {}, workflow);
  onRefreshRequest = () => assert.equal(controller.view.captureRecovery, 'submit');
  await controller.initialize();
  assert.equal(controller.view.captureRecovery, 'submit');
  assert.equal(controller.view.submissionRequested, undefined);
  assert.equal(controller.view.reason, 'session_ended');
  assert.equal(controller.view.deadline, END);
  assert.equal(recording.isRecording, false);
  assert.equal(workflow.permits(id, 'codex'), false);
  assert.equal(controller.view.uploadConsent, false);
  assert.equal((await queue.getEvidenceConsent(id))?.captureClosed, true);
  assert.equal(await queue.getPendingCount(), 1);

  await controller.stopAndSubmit();
  assert.equal(controller.view.state, 'submitted', JSON.stringify(controller.view));
  assert.equal(await queue.getPendingCount(), 0);
 });
 test('bundle cannot be broadened to AI categories or another processor before authorization', () => {
  const bundle = createWorkflowBundle(randomUUID(), policy(), [W]); assert.ok(validWorkflowStartBundle(bundle));
  assert.equal(validWorkflowStartBundle({ ...bundle, disclosure: { ...bundle.disclosure, categories: ['ai_interactions'] } }), false);
  assert.equal(validWorkflowStartBundle({ ...bundle, processing: { ...bundle.processing, approval_action: 'approve_upload' } }), false);
  assert.equal(validWorkflowStartBundle({ ...bundle, upload: undefined }), false);
 });
});
