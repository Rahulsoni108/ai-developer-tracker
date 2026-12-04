import type { RecordingController } from './recording';
import type { ActivityWriter } from './jsonlWriter';
import { discoverCursorWorkspace, isCursorEnvironment, type CursorDiscoveryResult } from './cursorDiscovery';
import { CursorSqliteReader, type CursorReadBatch } from './cursorSqliteReader';
import { CursorEventParser } from './cursorEventParser';
import { IDE_RETRY_LIMIT, isRetryableIdeReadError } from './ideCaptureRetry';
import { PrivacyFilter } from './privacyFilter';

export type CursorCaptureState =
	| 'not_started'
	| 'initializing'
	| 'ready'
	| 'interrupted'
	| 'unavailable'
	| 'stopped';

export interface CursorCaptureOptions {
	workspacePath: string;
	approvedWorkspaceId: () => string | undefined;
	appName?: string;
	pollIntervalMs?: number;
	cursorUserDir?: string;
	privacyFilter?: PrivacyFilter;
	onDiagnostic?: (diagnostic: string, details?: unknown) => void;
	onStateChange?: (state: CursorCaptureState) => void;
}

/**
 * Coordinates Cursor IDE discovery, SQLite reader polling, and event parser
 * during active assessment recordings.
 */
export class CursorCapture {
	private reader?: CursorSqliteReader;
	private parser?: CursorEventParser;
	private readonly lifecycle: { dispose(): void };
	private disposed = false;
	private state: CursorCaptureState = 'not_started';
	private discovery?: CursorDiscoveryResult;
	private startPromise?: Promise<boolean>;
	private recordingId?: string;

	constructor(
		private readonly recording: RecordingController,
		private readonly writer: ActivityWriter,
		private readonly options: CursorCaptureOptions
	) {
		this.lifecycle = recording.addLifecycleListener({
			prepare: async () => {},
			started: (id) => { this.startPromise = this.onStarted(id); },
			stopped: id => { if (this.recordingId === id) { void this.onStopped(); } },
			cancelled: id => { if (this.recordingId === id) { void this.onStopped(); } }
		});
	}

	getState(): CursorCaptureState {
		return this.state;
	}

	async waitForReady(): Promise<boolean> {
		const startup = this.startPromise;
		return (!startup || await startup) && this.startPromise === startup && this.state === 'ready';
	}

	getDiscovery(): CursorDiscoveryResult | undefined {
		return this.discovery;
	}

	getReader(): CursorSqliteReader | undefined {
		return this.reader;
	}

	getParser(): CursorEventParser | undefined {
		return this.parser;
	}

	async onStarted(recordingId: string): Promise<boolean> {
		const isCurrent = () => !this.disposed && this.recording.isRecording && this.recording.sessionId === recordingId;
		if (!isCurrent()) {
			return false;
		}
		this.recordingId = recordingId;

		// Check if environment is Cursor
		const appName = this.options.appName ?? (typeof process !== 'undefined' ? process.env.CURSOR_APP_NAME : undefined);
		if (this.options.appName !== undefined && !isCursorEnvironment(appName)) {
			this.setState('unavailable');
			return false;
		}

		const workspaceId = this.options.approvedWorkspaceId();
		if (!workspaceId) {
			this.setState('unavailable');
			this.options.onDiagnostic?.('workspace_not_approved');
			return false;
		}
		const authorized = () => isCurrent() && this.options.approvedWorkspaceId() === workspaceId;
		this.setState('initializing');

		const discovery = await discoverCursorWorkspace(this.options.workspacePath, {
			appName: this.options.appName,
			cursorUserDir: this.options.cursorUserDir,
			requireCursorApp: this.options.appName !== undefined
		});
		if (!authorized()) { return false; }
		this.discovery = discovery;

		if (discovery.status !== 'ready' || !discovery.stateDbPath) {
			this.setState(discovery.status === 'not_cursor' ? 'unavailable' : 'interrupted');
			this.options.onDiagnostic?.('discovery_failed', discovery);
			return false;
		}

		let failures = 0;
		const reader = new CursorSqliteReader({
			stateDbPath: discovery.stateDbPath,
			startTimestampMs: Date.now(),
			pollIntervalMs: this.options.pollIntervalMs ?? 1000,
			onDiagnostic: (diag, details) => {
				if (this.reader === reader && authorized()) {
					if (diag === 'poll_completed') { failures = 0; this.setState('ready'); }
					if (diag === 'db_not_found' || diag === 'db_busy' || diag === 'db_error') {
						this.setState('interrupted');
						if (!isRetryableIdeReadError(details) || ++failures > IDE_RETRY_LIMIT) { reader.stopPolling(); }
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
		const parser = new CursorEventParser(this.writer, {
			recordingSessionId: recordingId,
			workspaceId,
			sourceSessionId: discovery.workspaceId,
			privacyFilter: this.options.privacyFilter,
			onDiagnostic: (diag, details) => this.options.onDiagnostic?.(diag, details)
		});
		this.reader = reader;
		this.parser = parser;

		const processBatch = async (batch: CursorReadBatch) => {
			if (!authorized() || this.reader !== reader || this.state !== 'ready') {
				return;
			}
			for (const p of batch.prompts) {
				await parser.handlePrompt(p);
			}
			for (const g of batch.generations) {
				await parser.handleGeneration(g);
			}
		};

		this.setState('ready');
		await processBatch(first);
		if (!authorized() || this.reader !== reader) { return false; }
		reader.startPolling(processBatch, authorized);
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

	private setState(newState: CursorCaptureState): void {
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
