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

export class NativeIdeChatCapture {
	private readonly captures = new Map<NativeIdeProvider, Capture>();
	private readonly connecting = new Set<NativeIdeProvider>();
	private readonly listener: { dispose(): void };
	private readonly timer: ReturnType<typeof setInterval>;
	private generation = 0;
	private batch?: Promise<void>;
	private disposed = false;

	constructor(private readonly recording: RecordingController, private readonly writer: ActivityWriter,
		private readonly workflow: Pick<AssessmentWorkflowConsent, 'permits' | 'enrollNative'>,
		private readonly notice: (provider: NativeIdeProvider, state: State) => void,
		private readonly now: () => number = Date.now) {
		this.listener = recording.addLifecycleListener({ prepare: async () => {}, started: () => {},
			stopped: () => this.captures.clear(), cancelled: () => this.captures.clear() });
		this.timer = setInterval(() => { void this.poll(); }, 1000);
		this.timer.unref?.();
	}

	getApprovals(id: string, provider: NativeIdeProvider): { sourceSessionId: string; workspaceId: string }[] {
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
		this.connecting.add(provider);
		this.notice(provider, 'initializing');
		try {
			let sinceMs = this.now();
			if (!reconnecting) {
				const consentedAt = await this.workflow.enrollNative(identity, confirm, provider);
				if (!consentedAt) { this.notice(provider, 'declined'); return; }
				if (!this.current(id, provider)) { throw new Error('Chat permission ended'); }
				const consentTime = Date.parse(consentedAt);
				if (!Number.isFinite(consentTime)) { throw new Error('Chat permission time is invalid'); }
				sinceMs = Math.max(this.now(), consentTime);
			}
			// Verify the selected chat before announcing readiness, including on reconnect.
			await (reconnecting ? existing.chat : chat).read(sinceMs);
			if (!this.current(id, provider)) { throw new Error('Chat permission ended'); }
			if (reconnecting) {
				if (this.captures.get(provider) !== existing) { return; }
				existing.failedReads = 0;
			} else {
				this.captures.set(provider, { recordingId: id, chat, sinceMs: Math.max(this.now(), sinceMs),
					generation: this.generation++, index: 0, seen: new Set(), failedReads: 0 });
			}
			this.notice(provider, 'ready');
		} catch (error) {
			if (this.disposed || this.recording.sessionId !== id) { return; }
			if (reconnecting) {
				this.readFailed(provider, existing, error);
			} else {
				const priorChatActive = existing && !existing.failedReads && this.captures.get(provider) === existing && this.current(id, provider);
				this.notice(provider, priorChatActive ? 'selection_unavailable' : 'unavailable');
			}
		} finally { this.connecting.delete(provider); }
	}

	private current(id: string, provider: NativeIdeProvider): boolean {
		return !this.disposed && this.recording.isRecording && this.recording.sessionId === id && this.workflow.permits(id, provider);
	}

	poll(): Promise<void> {
		if (this.batch) { return this.batch; }
		this.batch = this.captureBatch().finally(() => { this.batch = undefined; });
		return this.batch;
	}

	private async captureBatch(): Promise<void> {
		for (const [provider, capture] of this.captures) {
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
			try {
				for (const message of messages.sort((a, b) => a.timestampMs - b.timestampMs)) {
					if (!authorized() || capture.failedReads) { break; }
					const key = message.role + ':' + message.id;
					if (message.timestampMs <= capture.sinceMs || message.timestampMs > this.now() || capture.seen.has(key)) { continue; }
					if (capture.seen.size >= 4096) { throw new Error('Chat capture limit reached'); }
					await this.write(capture, message);
					capture.seen.add(key);
				}
			} catch {
				this.interrupt(provider, capture);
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

	async flush(): Promise<void> { await this.batch; }

	dispose(): void {
		this.disposed = true;
		clearInterval(this.timer);
		this.listener.dispose();
		this.captures.clear();
	}
}
