import { DISCLOSURE_SOURCE_LABELS } from './assessmentDisclosure';
import type { NativeProvider } from './assessmentNativeSession';
import type { CodexSessionRegistration } from './codexSessionDiscovery';

export const CONNECT_AI_CHAT_ACTION = 'Connect AI Chat';
export const assessmentChatAction = (connectedSessions: number): string =>
	connectedSessions > 0 ? 'Connect Another AI Chat' : CONNECT_AI_CHAT_ACTION;
export const LAUNCH_ASSESSMENT_AI_SESSION = 'ai-developer-tracker.launchAssessmentAiSession';
export type TrackedAiProvider = 'codex' | 'claude';
export type AssessmentAiChoice = (
	{ mode: 'native'; provider: NativeProvider } | { mode: 'launch'; provider: TrackedAiProvider }
) & { label: string; description: string };

export async function assessmentAiChoices(native: readonly NativeProvider[], supportsNative: (provider: NativeProvider) => Promise<boolean>,
	tracked: () => Promise<readonly TrackedAiProvider[]>): Promise<AssessmentAiChoice[]> {
	const [results, launches] = await Promise.all([Promise.allSettled(native.map(supportsNative)), tracked()]);
	const choices: AssessmentAiChoice[] = [];
	for (const [index, provider] of native.entries()) {
		const result = results[index];
		if (result.status === 'fulfilled' && result.value) {
			choices.push({ mode: 'native', provider, label: provider === 'codex' ? 'Existing Codex chats' : DISCLOSURE_SOURCE_LABELS[provider],
				description: provider === 'codex' ? 'Connect detected assessment chats in this workspace' : 'Connect a saved chat in this workspace' });
		}
	}
	for (const provider of launches) {
		choices.push({ mode: 'launch', provider, label: provider === 'codex' ? 'Codex CLI in Terminal' : DISCLOSURE_SOURCE_LABELS[provider],
			description: provider === 'codex' ? 'Start a new tracked terminal session. Sign-in may be required.' : 'Launch a new tracked session' });
	}
	return choices;
}

/** Only suggest a sole workspace match created in this recording. The caller still verifies identity and asks for consent. */
export function suggestAssessmentChat<T>(candidates: readonly T[], recordingStartedAt: string | undefined, createdAt: (candidate: T) => string | undefined): T | undefined {
	if (candidates.length !== 1 || !recordingStartedAt) { return undefined; }
	const candidate = candidates[0];
	return Date.parse(createdAt(candidate) ?? '') >= Date.parse(recordingStartedAt) ? candidate : undefined;
}

export function pendingAssessmentCodexChats(candidates: readonly CodexSessionRegistration[], recordingId: string,
	startedAt: string | undefined, connectedIds: readonly string[]): CodexSessionRegistration[] {
	const start = Date.parse(startedAt ?? '');
	const connected = new Set(connectedIds);
	return candidates.filter(chat => chat.recordingSessionId === recordingId && chat.sourceSessionId && chat.workspaceId
		&& Date.parse(chat.createdAt ?? '') >= start && !connected.has(chat.sourceSessionId)
		&& (chat.reason === 'recent_workspace_match' || chat.reason === 'multiple_matches'));
}
