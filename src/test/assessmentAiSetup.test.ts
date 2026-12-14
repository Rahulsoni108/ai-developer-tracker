import * as assert from 'node:assert/strict';
import { assessmentAiChoices, pendingAssessmentCodexChats, suggestAssessmentChat } from '../assessmentAiSetup';
import type { CodexSessionRegistration } from '../codexSessionDiscovery';

suite('Optional assessment AI setup', () => {
	test('offers the current editor’s native provider and approved tracked launches', async () => {
		const choices = await assessmentAiChoices(['codex', 'cursor'], async provider => provider === 'cursor', async () => ['claude']);
		assert.deepEqual(choices.map(({ mode, provider, label }) => ({ mode, provider, label })), [
			{ mode: 'native', provider: 'cursor', label: 'Cursor' },
			{ mode: 'launch', provider: 'claude', label: 'Claude Code' }
		]);
	});
	test('a failed native capability check leaves other supported choices usable', async () => {
		const choices = await assessmentAiChoices(['codex', 'copilot'], async provider => {
			if (provider === 'codex') { throw new Error('Synthetic failure'); }
			return true;
		}, async () => []);
		assert.deepEqual(choices.map(choice => choice.provider), ['copilot']);
		assert.deepEqual(await assessmentAiChoices(['codex', 'copilot'], async () => false, async () => []), []);
	});
	test('distinguishes existing Codex chats from a new terminal session', async () => {
		const choices = await assessmentAiChoices(['codex'], async () => true, async () => ['codex']);
		assert.deepEqual(choices.map(choice => [choice.mode, choice.label]), [
			['native', 'Existing Codex chats'], ['launch', 'Codex CLI in Terminal']
		]);
	});
	test('offers new verified workspace chats, including multiple matches, for the active recording only', () => {
		const start = '2030-01-01T10:00:00.000Z';
		const candidate: CodexSessionRegistration = { recordingSessionId: 'current', sourceSessionId: 'new',
			sourceFileId: 'file', sourceFileReference: 'reference', workspaceId: 'assessment', createdAt: start,
			status: 'eligible', reason: 'recent_workspace_match' };
		const second: CodexSessionRegistration = { ...candidate, sourceSessionId: 'second', status: 'ambiguous', reason: 'multiple_matches' };
		assert.deepEqual(pendingAssessmentCodexChats([candidate, second, { ...candidate, sourceSessionId: 'already-connected' },
			{ ...candidate, createdAt: '2030-01-01T09:59:59.000Z' }, { ...candidate, workspaceId: undefined },
			{ ...candidate, recordingSessionId: 'previous' }, { ...candidate, reason: 'duplicate_source_id' }],
			'current', start, ['already-connected']), [candidate, second]);
	});
	test('suggests a single recent workspace match and leaves old or ambiguous identities to the picker', () => {
		const start = '2030-01-01T10:00:00.000Z';
		const recent = { createdAt: '2030-01-01T10:01:00.000Z' };
		const older = { createdAt: '2030-01-01T09:59:59.000Z' };
		assert.equal(suggestAssessmentChat([recent], start, chat => chat.createdAt), recent);
		assert.equal(suggestAssessmentChat([recent, older], start, chat => chat.createdAt), undefined);
		assert.equal(suggestAssessmentChat([older], start, chat => chat.createdAt), undefined);
		assert.equal(suggestAssessmentChat([recent], start, () => undefined), undefined);
	});
});
