import type { NativeIdeProvider } from './assessmentNativeSession';
import type { AssessmentWorkflowConsent } from './assessmentWorkflowConsent';
import { createCopilotEvent, createCursorEvent } from './eventSchema';
import { IDE_RETRY_LIMIT, isRetryableIdeReadError } from './ideCaptureRetry';
import type { ActivityWriter } from './jsonlWriter';
import type { NativeIdeChat, NativeIdeMessage } from './nativeIdeChatSources';
import type { RecordingController } from './recording';

type State = 'initializing' | 'ready' | 'retrying' | 'recovered' | 'interrupted' | 'unavailable' | 'selection_unavailable' | 'declined';
interface Capture {
	recordingId: string;
	chat: NativeIdeChat;
	sinceMs: number;
	generation: number;
	index: number;
	seen: Set<string>;
	failedReads: number;
}
interface AcceptedBatch {
	capture: Capture;
	draining: boolean;
}

export class NativeIdeChatCapture {
	private readonly captures = new Map<NativeIdeProvider, Capture>();
	private readonly connecting = new Map<NativeIdeProvider, { recordingId: string }>();
	private readonly batches = new Map<string, Promise<void>>();
	private readonly acceptedBatches = new Map<string, AcceptedBatch>();
	private readonly listener: { dispose(): void };
	private readonly timer: ReturnType<typeof setInterval>;
	private generation = 0;
	private disposed = false;

	constructor(private readonly recording: RecordingController, private readonly writer: ActivityWriter,
		private readonly workflow: Pick<AssessmentWorkflowConsent, 'permits' | 'enrollNative'>,
		private readonly notice: (provider: NativeIdeProvider, state: State) => void,
		private readonly now: () => number = Date.now) {
		this.listener = recording.addLifecycleListener({ prepare: async () => {}, started: () => {},
			stopped: id => this.clearRecording(id), cancelled: id => this.clearRecording(id) });
		this.timer = setInterval(() => { void this.poll(); }, 1000);
		this.timer.unref?.();
	}

	getApprovals(id: string, provider: NativeIdeProvider): { sourceSessionId: string; workspaceId: string }[] {
		const batch = this.acceptedBatches.get(id);
		if (batch?.draining && batch.capture.chat.provider === provider) {
			// EventPersistence snapshots this exact source as the recording stops.
			const { sourceSessionId, workspaceId } = batch.capture.chat.identity;
			return [{ sourceSessionId, workspaceId }];
		}
		const capture = this.captures.get(provider);
		if (!capture || capture.failedReads || capture.recordingId !== id || !this.current(id, provider)) { return []; }
		const { sourceSessionId, workspaceId } = capture.chat.identity;
		return [{ sourceSessionId, workspaceId }];
	}

	async connect(id: string, chat: NativeIdeChat, confirm: (notice: string) => Promise<boolean>): Promise<void> {
		const { provider, identity } = chat;
		if (!this.current(id, provider) || this.connecting.has(provider)) { return; }
		const existing = this.captures.get(provider);
		const reconnecting = existing?.chat.identity.sourceFileReference === identity.sourceFileReference;
		const request = { recordingId: id };
		this.connecting.set(provider, request);
		const ownsRequest = () => this.connecting.get(provider) === request;
		const current = () => ownsRequest() && this.current(id, provider);
		this.notice(provider, 'initializing');
		try {
			let sinceMs = this.now();
			if (!reconnecting) {
				const consentedAt = await this.workflow.enrollNative(identity, async detail => current() && await confirm(detail) && current(), provider);
				if (!current()) { throw new Error('Chat permission ended'); }
				if (!consentedAt) { this.notice(provider, 'declined'); return; }
				const consentTime = Date.parse(consentedAt);
				if (!Number.isFinite(consentTime)) { throw new Error('Chat permission time is invalid'); }
				sinceMs = Math.max(this.now(), consentTime);
			}
			// Verify the selected chat before announcing readiness, including on reconnect.
			await (reconnecting ? existing.chat : chat).read(sinceMs);
			if (!current()) { throw new Error('Chat permission ended'); }
			if (reconnecting) {
				if (this.captures.get(provider) !== existing) { return; }
				existing.failedReads = 0;
			} else {
				this.captures.set(provider, { recordingId: id, chat, sinceMs: Math.max(this.now(), sinceMs),
					generation: this.generation++, index: 0, seen: new Set(), failedReads: 0 });
			}
			this.notice(provider, 'ready');
		} catch (error) {
			if (!ownsRequest()) { return; }
			if (reconnecting) {
				this.readFailed(provider, existing, error);
			} else {
				const priorChatActive = existing && !existing.failedReads && this.captures.get(provider) === existing && this.current(id, provider);
				this.notice(provider, priorChatActive ? 'selection_unavailable' : 'unavailable');
			}
		} finally {
			if (this.connecting.get(provider) === request) { this.connecting.delete(provider); }
		}
	}

	private clearRecording(id: string): void {
		for (const [provider, capture] of this.captures) {
			if (capture.recordingId === id) { this.captures.delete(provider); }
		}
		for (const [provider, request] of this.connecting) {
			if (request.recordingId === id) { this.connecting.delete(provider); }
		}
	}

	private current(id: string, provider: NativeIdeProvider): boolean {
		return !this.disposed && this.recording.isRecording && this.recording.sessionId === id && this.workflow.permits(id, provider);
	}

	/** Called synchronously before Stop & Submit stops recording and clears live grants. */
	prepareStopForSubmission(id: string): void {
		const batch = this.acceptedBatches.get(id);
		if (!batch) { return; }
		const provider = batch.capture.chat.provider;
		if (this.captures.get(provider) === batch.capture && !batch.capture.failedReads && this.current(id, provider)) {
			batch.draining = true;
		}
	}

	poll(): Promise<void> {
		const id = this.recording.sessionId;
		if (!id || this.disposed) { return Promise.resolve(); }
		const existing = this.batches.get(id);
		if (existing) { return existing; }
		const batch = this.captureBatch(id).finally(() => { this.batches.delete(id); });
		this.batches.set(id, batch);
		return batch;
	}

	private async captureBatch(id: string): Promise<void> {
		for (const [provider, capture] of this.captures) {
			if (capture.recordingId !== id) { continue; }
			const authorized = () => this.captures.get(provider) === capture && this.current(capture.recordingId, provider);
			if (!authorized()) { this.interrupt(provider, capture); continue; }
			let messages: NativeIdeMessage[];
			try {
				messages = await capture.chat.read(capture.sinceMs);
			} catch (error) {
				this.readFailed(provider, capture, error);
				continue;
			}
			if (!authorized()) { this.interrupt(provider, capture); continue; }
			if (capture.failedReads) {
				capture.failedReads = 0;
				this.notice(provider, 'recovered');
			}
			const acceptedAt = this.now();
			const batch = { capture, draining: false };
			this.acceptedBatches.set(id, batch);
			try {
				for (const message of messages.sort((a, b) => a.timestampMs - b.timestampMs)) {
					if (this.disposed || (!batch.draining && (!authorized() || capture.failedReads))) { break; }
					const key = message.role + ':' + message.id;
					if (message.timestampMs <= capture.sinceMs || message.timestampMs > acceptedAt || capture.seen.has(key)) { continue; }
					if (capture.seen.size >= 4096) { throw new Error('Chat capture limit reached'); }
					await this.write(capture, message);
					capture.seen.add(key);
				}
			} catch {
				this.interrupt(provider, capture);
			} finally {
				this.acceptedBatches.delete(id);
			}
		}
	}

	private readFailed(provider: NativeIdeProvider, capture: Capture, error: unknown): void {
		if (this.captures.get(provider) !== capture) { return; }
		if (this.current(capture.recordingId, provider) && isRetryableIdeReadError(error) && capture.failedReads < IDE_RETRY_LIMIT) {
			if (++capture.failedReads === 1) { this.notice(provider, 'retrying'); }
		} else { this.interrupt(provider, capture); }
	}

	private interrupt(provider: NativeIdeProvider, capture: Capture): void {
		if (this.captures.get(provider) !== capture) { return; }
		this.captures.delete(provider);
		this.notice(provider, 'interrupted');
	}

	private write(capture: Capture, message: NativeIdeMessage): Promise<void> {
		const { sourceSessionId, workspaceId, sourceFileReference } = capture.chat.identity;
		const prompt = message.role === 'prompt';
		const event = {
			eventType: prompt ? 'ai.prompt.submitted' as const : 'ai.response.completed' as const,
			sessionId: capture.recordingId, workspaceId, sourceSessionId, attribution: 'unknown' as const, timestamp: new Date(message.timestampMs)
		};
		const payload = { text: message.text, messageId: message.id };
		const record = { sourceFileReference, recordIndex: ++capture.index, generation: capture.generation,
			byteLength: Buffer.byteLength(message.text), byteOffset: 0 };
		return this.writer.write(capture.chat.provider === 'cursor'
			? createCursorEvent({ ...event, payload: { ...payload, sourceRecord: { ...record, recordType: prompt ? 'cursor_prompt' : 'cursor_generation' } } })
			: createCopilotEvent({ ...event, payload: { ...payload, sourceRecord: { ...record, recordType: prompt ? 'copilot_turn' : 'copilot_message' } } }));
	}

	async flush(id?: string): Promise<void> {
		if (id) { await this.batches.get(id); }
		else { await Promise.all(this.batches.values()); }
	}

	dispose(): void {
		this.disposed = true;
		clearInterval(this.timer);
		this.listener.dispose();
		this.captures.clear();
		this.connecting.clear();
		this.acceptedBatches.clear();
	}
}
