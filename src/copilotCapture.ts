import type { RecordingController } from './recording';
import type { ActivityWriter } from './jsonlWriter';
import { discoverCopilotWorkspace, type CopilotDiscoveryOptions, type CopilotDiscoveryResult } from './copilotDiscovery';
import { CopilotChatReader, type CopilotReadBatch } from './copilotChatReader';
import { CopilotEventParser } from './copilotEventParser';
import { IDE_RETRY_LIMIT, isRetryableIdeReadError, retryIdeDiscovery } from './ideCaptureRetry';
import { PrivacyFilter } from './privacyFilter';

export type CopilotCaptureState =
	| 'not_started'
	| 'initializing'
	| 'ready'
	| 'interrupted'
	| 'unavailable'
	| 'stopped';

export interface CopilotCaptureOptions extends CopilotDiscoveryOptions {
	workspacePath: string;
	approvedWorkspaceId: () => string | undefined;
	pollIntervalMs?: number;
	privacyFilter?: PrivacyFilter;
	onDiagnostic?: (diagnostic: string, details?: unknown) => void;
	onStateChange?: (state: CopilotCaptureState) => void;
}

/**
 * Coordinates GitHub Copilot Chat workspace discovery, JSONL polling, and event parsing
 * during active assessment recordings.
 */
export class CopilotCapture {
	private reader?: CopilotChatReader;
	private parser?: CopilotEventParser;
	private readonly lifecycle: { dispose(): void };
	private disposed = false;
	private state: CopilotCaptureState = 'not_started';
	private discovery?: CopilotDiscoveryResult;
	private startPromise?: Promise<boolean>;
	private recordingId?: string;

	constructor(
		private readonly recording: RecordingController,
		private readonly writer: ActivityWriter,
		private readonly options: CopilotCaptureOptions
	) {
		this.lifecycle = recording.addLifecycleListener({
			prepare: async () => {},
			started: (id) => { this.startPromise = this.onStarted(id); },
			stopped: id => { if (this.recordingId === id) { void this.onStopped(); } },
			cancelled: id => { if (this.recordingId === id) { void this.onStopped(); } }
		});
	}

	getState(): CopilotCaptureState {
		return this.state;
	}

	async waitForReady(): Promise<boolean> {
		const startup = this.startPromise;
		return (!startup || await startup) && this.startPromise === startup && this.state === 'ready';
	}

	getDiscovery(): CopilotDiscoveryResult | undefined {
		return this.discovery;
	}

	getReader(): CopilotChatReader | undefined {
		return this.reader;
	}

	getParser(): CopilotEventParser | undefined {
		return this.parser;
	}

	async onStarted(recordingId: string): Promise<boolean> {
		const isCurrent = () => !this.disposed && this.recording.isRecording && this.recording.sessionId === recordingId;
		if (!isCurrent()) {
			return false;
		}
		this.recordingId = recordingId;

		const workspaceId = this.options.approvedWorkspaceId();
		if (!workspaceId) {
			this.setState('unavailable');
			this.options.onDiagnostic?.('workspace_not_approved');
			return false;
		}
		const authorized = () => isCurrent() && this.options.approvedWorkspaceId() === workspaceId;
		this.setState('initializing');

		const discovery = await retryIdeDiscovery(() => discoverCopilotWorkspace(this.options.workspacePath, this.options),
			result => result.status === 'chat_sessions_missing', authorized, this.options.pollIntervalMs);
		if (!discovery || !authorized()) { return false; }
		this.discovery = discovery;

		if (discovery.status !== 'ready') {
			this.setState(discovery.status === 'chat_sessions_missing' ? 'interrupted' : 'unavailable');
			this.options.onDiagnostic?.('discovery_failed', discovery);
			return false;
		}

		let failures = 0;
		const reader = new CopilotChatReader({
			chatSessionsDir: discovery.chatSessionsDir,
			startTimestampMs: Date.now(),
			pollIntervalMs: this.options.pollIntervalMs ?? 1000,
			onDiagnostic: (diag, details) => {
				if (this.reader === reader && authorized()) {
					if (diag === 'poll_completed') { failures = 0; this.setState('ready'); }
					if (diag === 'directory_not_found') {
						this.setState('interrupted');
						if (!isRetryableIdeReadError(details) || ++failures > IDE_RETRY_LIMIT) { reader.stop(); }
					}
				}
				this.options.onDiagnostic?.(diag, details);
			}
		});

		const first = await reader.readOnce();
		if (!authorized() || !first.ok) {
			reader.dispose();
			if (isCurrent()) { this.setState('interrupted'); }
			return false;
		}
		const parser = new CopilotEventParser(this.writer, {
			recordingSessionId: recordingId,
			workspaceId,
			sourceSessionId: discovery.workspaceId,
			privacyFilter: this.options.privacyFilter,
			onDiagnostic: (diag, details) => this.options.onDiagnostic?.(diag, details)
		});
		this.reader = reader;
		this.parser = parser;

		const processBatch = async (batch: CopilotReadBatch) => {
			if (!authorized() || this.reader !== reader || this.state !== 'ready') {
				return;
			}
			for (const p of batch.prompts) {
				await parser.handlePrompt(p);
			}
			for (const r of batch.responses) {
				await parser.handleResponse(r);
			}
		};

		this.setState('ready');
		await processBatch(first);
		if (!authorized() || this.reader !== reader) { return false; }
		reader.start(processBatch, authorized);
		return true;
	}

	async onStopped(): Promise<void> {
		this.recordingId = undefined;
		this.startPromise = undefined;
		this.discovery = undefined;
		this.reader?.dispose();
		this.reader = undefined;
		this.parser?.dispose();
		this.parser = undefined;
		this.setState('stopped');
	}

	private setState(newState: CopilotCaptureState): void {
		if (this.state !== newState) {
			this.state = newState;
			this.options.onStateChange?.(newState);
		}
	}

	dispose(): void {
		this.disposed = true;
		this.lifecycle.dispose();
		void this.onStopped();
	}
}
