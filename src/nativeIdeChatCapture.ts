import type { NativeIdeProvider } from './assessmentNativeSession';
import type { AssessmentWorkflowConsent } from './assessmentWorkflowConsent';
import { createCopilotEvent, createCursorEvent } from './eventSchema';
import type { ActivityWriter } from './jsonlWriter';
import type { NativeIdeChat, NativeIdeMessage } from './nativeIdeChatSources';
import type { RecordingController } from './recording';

type State = 'initializing' | 'ready' | 'interrupted' | 'unavailable' | 'selection_unavailable' | 'declined';
interface Capture {
	recordingId: string;
	chat: NativeIdeChat;
	sinceMs: number;
	generation: number;
	index: number;
	seen: Set<string>;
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
		if (!capture || capture.recordingId !== id || !this.current(id, provider)) { return []; }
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
			} else {
				this.captures.set(provider, { recordingId: id, chat, sinceMs: Math.max(this.now(), sinceMs),
					generation: this.generation++, index: 0, seen: new Set() });
			}
			this.notice(provider, 'ready');
		} catch {
			if (this.disposed || this.recording.sessionId !== id) { return; }
			if (reconnecting) {
				if (this.captures.get(provider) === existing) {
					this.captures.delete(provider);
					this.notice(provider, 'interrupted');
				}
			} else {
				const priorChatActive = existing && this.captures.get(provider) === existing && this.current(id, provider);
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
			try {
				if (!authorized()) { throw new Error('Chat permission ended'); }
				const messages = await capture.chat.read(capture.sinceMs);
				for (const message of messages.sort((a, b) => a.timestampMs - b.timestampMs)) {
					if (!authorized()) { break; }
					const key = message.role + ':' + message.id;
					if (message.timestampMs <= capture.sinceMs || message.timestampMs > this.now() || capture.seen.has(key)) { continue; }
					if (capture.seen.size >= 4096) { throw new Error('Chat capture limit reached'); }
					await this.write(capture, message);
					capture.seen.add(key);
				}
			} catch {
				if (this.captures.get(provider) === capture) {
					this.captures.delete(provider);
					this.notice(provider, 'interrupted');
				}
			}
		}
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
