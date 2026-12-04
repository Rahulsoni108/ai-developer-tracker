import * as assert from 'node:assert/strict';
import { assessmentAiChoices, suggestAssessmentChat } from '../assessmentAiSetup';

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
