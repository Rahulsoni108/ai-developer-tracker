import { join } from 'node:path';
import type { RecordingController } from './recording';
import type { CodexSessionRegistration, ApprovedWorkspace } from './codexSessionDiscovery';

export interface NativeSessionPickItem {
	label: string;
	description: string;
	detail: string;
	sourceFileId: string;
	resolvedPath: string; // absolute path — used only internally for connect(), never displayed
}

export type AssessmentNativeDiagnostic =
	| 'prompt_shown'
	| 'review_selected'
	| 'not_now_selected'
	| 'quiet_selected'
	| 'prompt_dismissed'
	| 'native_unsupported'
	| 'candidates_declined'
	| 'not_recording'
	| 'quieted'
	| 'busy'
	| 'no_items'
	| 'prompt_failed'
	| 'connect_ready';

export interface AssessmentNativeDiscoveryOptions {
	confirm: (notice: string) => Promise<boolean>;
	/** Maximum candidates to show at once in a multi-session picker */
	maxPickerItems?: number;
	/** Injected for testing */
	notification?: (message: string, ...actions: string[]) => PromiseLike<string | undefined>;
	picker?: (items: readonly NativeSessionPickItem[]) => PromiseLike<readonly NativeSessionPickItem[] | undefined>;
	onDiagnostic?: (diagnostic: AssessmentNativeDiagnostic) => void;
}

export interface AssessmentNativeDiscoveryConnector {
	/** Connect to a verified session file. Returns true on success. */
	connect(filePath: string, sessionsDirectory: string, workspaces: readonly ApprovedWorkspace[], confirm: (notice: string) => Promise<boolean>): Promise<boolean>;
	/** Returns the sessions root directory string (configured from settings). */
	sessionsDirectory(): string;
	/** Returns current approved workspace folders. */
	workspaces(): readonly ApprovedWorkspace[];
	/** Resolves the exact absolute path of a discovered candidate from discovery registry. */
	resolvePath?(sourceFileId: string): string | undefined;
	/** Checks if native sessions are supported on Rails backend. */
	supportsNative?(): Promise<boolean>;
}

export const REVIEW_ACTION = 'Review Permissions';
export const NOT_NOW_ACTION = 'Not Now';
export const QUIET_ACTION = "Don't Ask Again For This Assessment";

/** Manages automatic native Codex session discovery notifications during active assessments. */
export class AssessmentNativeDiscovery {
	private readonly reviewed = new Map<string, Set<string>>(); // recordingId -> Set<sourceFileId>
	private readonly quieted = new Set<string>(); // recordingId
	private prompting?: string;
	private deferred?: { recordingId: string; candidates: readonly CodexSessionRegistration[] };
	private readonly lifecycleHandle: { dispose(): void };

	constructor(
		private readonly recording: Pick<RecordingController, 'isRecording' | 'sessionId' | 'addLifecycleListener'>,
		private readonly connector: AssessmentNativeDiscoveryConnector,
		private readonly options: AssessmentNativeDiscoveryOptions
	) {
		this.lifecycleHandle = recording.addLifecycleListener({
			prepare: async () => {},
			started: (sessionId: string) => { this.recordingStarted(sessionId); },
			stopped: () => {},
			cancelled: () => {}
		});
	}

	/** Called by onCandidatesChanged when an assessment IS active. */
	notify(candidates: readonly CodexSessionRegistration[]): void {
		if (!this.recording.isRecording) { this.options.onDiagnostic?.('not_recording'); return; }
		const recordingId = this.recording.sessionId;
		if (!recordingId) { return; }
		if (this.isQuieted(recordingId)) { this.options.onDiagnostic?.('quieted'); return; }
		if (this.prompting === recordingId) {
			this.deferred = { recordingId, candidates };
			this.options.onDiagnostic?.('busy');
			return;
		}
		if (!candidates.length) { return; }

		const checkAndPrompt = async () => {
			try {
				if (this.connector.supportsNative && !await this.connector.supportsNative()) {
					this.options.onDiagnostic?.('native_unsupported');
					return;
				}
				if (!this.recording.isRecording || this.recording.sessionId !== recordingId) {
					this.options.onDiagnostic?.('not_recording');
					return;
				}

				const reviewed = this.reviewed.get(recordingId);
				const unvisited = candidates.filter(c => !reviewed?.has(c.sourceFileId) && (c.status === 'eligible' || c.status === 'ambiguous'));
				if (!unvisited.length) {
					this.options.onDiagnostic?.('candidates_declined');
					return;
				}

				const sessDir = this.connector.sessionsDirectory();
				const items = this.buildPickItems(unvisited, sessDir);
				if (!items.length) {
					this.options.onDiagnostic?.('no_items');
					return;
				}

				await this.showPrompt(recordingId, items);
			} catch {
				this.options.onDiagnostic?.('prompt_failed');
			}
		};

		void checkAndPrompt();
	}

	/** An explicit Connect AI Chat request can review sessions the candidate previously deferred. */
	async reviewDetected(recordingId: string, candidates: readonly CodexSessionRegistration[]): Promise<boolean> {
		const items = this.buildPickItems(candidates, this.connector.sessionsDirectory());
		if (!items.length) { return false; }
		await this.showPrompt(recordingId, items, true);
		return true;
	}

	buildPickItems(candidates: readonly CodexSessionRegistration[], sessionsDirectory: string, maxItems = this.options.maxPickerItems ?? 10): NativeSessionPickItem[] {
		const result: NativeSessionPickItem[] = [];
		for (const candidate of candidates) {
			if (result.length >= maxItems) { break; }
			const sessionSuffix = candidate.sourceSessionId ? candidate.sourceSessionId.slice(-8) : 'unknown';
			const createdDisplay = candidate.createdAt ? formatUtcTime(candidate.createdAt) : 'unknown time';
			const workspaceDisplay = candidate.workspaceRelativeCwd ? `…/${candidate.workspaceRelativeCwd}` : 'workspace root';
			const label = `Codex session …${sessionSuffix}`;
			const description = `Started ${createdDisplay}`;
			const detail = `Workspace: ${workspaceDisplay} · Captures new prompts, responses and tool activity`;
			const resolvedPath = this.connector.resolvePath ? this.connector.resolvePath(candidate.sourceFileId) : resolveSessionPath(sessionsDirectory, join, candidate);
			if (!resolvedPath) { continue; }
			result.push({ label, description, detail, sourceFileId: candidate.sourceFileId, resolvedPath });
		}
		return result;
	}

	private async showPrompt(recordingId: string, items: NativeSessionPickItem[], requested = false): Promise<void> {
		const isCurrent = () => this.recording.isRecording && this.recording.sessionId === recordingId;
		if (this.prompting === recordingId || !isCurrent() || (!requested && this.isQuieted(recordingId))) {
			return;
		}

		this.prompting = recordingId;
		try {
			let selected: readonly NativeSessionPickItem[] | undefined = items;

			this.options.onDiagnostic?.('prompt_shown');
			if (items.length === 1 && !requested) {
				const item = items[0];
				if (this.reviewed.get(recordingId)?.has(item.sourceFileId)) { return; }

				const notify = this.options.notification ?? defaultNotification;
				const response = await notify(
					'Codex session detected for this assessment. Review the capture and sharing permissions for this chat?',
					REVIEW_ACTION, NOT_NOW_ACTION, QUIET_ACTION
				);

				if (!isCurrent()) { return; }

				if (response === QUIET_ACTION) {
					this.quieted.add(recordingId);
					this.options.onDiagnostic?.('quiet_selected');
					return;
				}
				if (response === NOT_NOW_ACTION) {
					this.markReviewed(recordingId, item.sourceFileId);
					this.options.onDiagnostic?.('not_now_selected');
					return;
				}
				if (response !== REVIEW_ACTION) {
					this.options.onDiagnostic?.('prompt_dismissed');
					return;
				} // dismissed
			} else if (items.length > 1) {
				const picker = this.options.picker ?? defaultPicker;
				selected = await picker(items);
				if (!isCurrent()) { return; }
				if (!selected?.length) {
					if (!requested) { for (const item of items) { this.markReviewed(recordingId, item.sourceFileId); } }
					this.options.onDiagnostic?.('prompt_dismissed');
					return;
				}
			}

			this.options.onDiagnostic?.('review_selected');
			const sessDir = this.connector.sessionsDirectory();
			const workspaces = this.connector.workspaces();
			for (const { resolvedPath, sourceFileId } of selected) {
				if (!isCurrent()) { break; }
				const connected = await this.connector.connect(resolvedPath, sessDir, workspaces, async notice => {
					if (!isCurrent()) { return false; }
					const confirmed = await this.options.confirm(notice);
					if (isCurrent() && !confirmed) { this.markReviewed(recordingId, sourceFileId); }
					return confirmed && isCurrent();
				});
				if (connected && isCurrent()) {
					this.markReviewed(recordingId, sourceFileId);
					this.options.onDiagnostic?.('connect_ready');
				}
			}
		} finally {
			if (this.prompting === recordingId) {
				this.prompting = undefined;
				const deferred = this.deferred;
				this.deferred = undefined;
				if (deferred?.recordingId === recordingId && isCurrent()) { this.notify(deferred.candidates); }
			}
		}
	}

	private markReviewed(recordingId: string, sourceFileId: string): void {
		if (!this.reviewed.has(recordingId)) { this.reviewed.set(recordingId, new Set()); }
		this.reviewed.get(recordingId)!.add(sourceFileId);
	}

	/** Returns true if auto-discovery should be suppressed (quieted for this recording). */
	isQuieted(recordingId: string): boolean {
		return this.quieted.has(recordingId);
	}

	/** Clear tracking state when a new recording starts. */
	recordingStarted(recordingId: string): void {
		this.reviewed.clear();
		this.quieted.delete(recordingId);
		this.deferred = undefined;
		this.prompting = undefined;
	}

	dispose(): void {
		this.lifecycleHandle.dispose();
	}
}

// --- Helpers ---

export function formatUtcTime(iso: string): string {
	try {
		const d = new Date(iso);
		if (isNaN(d.getTime())) { return iso; }
		return d.toUTCString().replace(' GMT', ' UTC');
	} catch {
		return iso;
	}
}

export function resolveSessionPath(
	sessionsDirectory: string,
	pathJoin: (...parts: string[]) => string,
	candidate: CodexSessionRegistration
): string | undefined {
	if (!candidate.sourceSessionId) { return undefined; }
	const id = candidate.sourceSessionId;
	if (!candidate.createdAt) {
		return pathJoin(sessionsDirectory, `${id}.jsonl`);
	}
	const d = new Date(candidate.createdAt);
	if (isNaN(d.getTime())) { return pathJoin(sessionsDirectory, `${id}.jsonl`); }
	const year = d.getUTCFullYear().toString();
	const month = (d.getUTCMonth() + 1).toString().padStart(2, '0');
	const day = d.getUTCDate().toString().padStart(2, '0');
	const hh = d.getUTCHours().toString().padStart(2, '0');
	const mm = d.getUTCMinutes().toString().padStart(2, '0');
	const ss = d.getUTCSeconds().toString().padStart(2, '0');
	const rolloutName = `rollout-${year}-${month}-${day}T${hh}-${mm}-${ss}-${id}.jsonl`;
	return pathJoin(sessionsDirectory, year, month, day, rolloutName);
}

async function getVscode(): Promise<typeof import('vscode')> {
	const mod = await import('vscode');
	return (mod as unknown as { default?: typeof import('vscode') }).default ?? mod;
}

export async function defaultNotification(message: string, ...actions: string[]): Promise<string | undefined> {
	const vscode = await getVscode();
	return vscode.window.showInformationMessage(message, ...actions);
}

export async function defaultPicker(items: readonly NativeSessionPickItem[]): Promise<NativeSessionPickItem[] | undefined> {
	const vscode = await getVscode();
	return vscode.window.showQuickPick(items.map(item => ({ ...item, picked: true })), {
		canPickMany: true,
		title: 'Detected Codex sessions for this assessment',
		placeHolder: 'Keep the assessment chats, then review capture and sharing for each'
	});
}
