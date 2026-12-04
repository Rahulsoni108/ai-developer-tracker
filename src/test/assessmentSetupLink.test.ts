import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { createAssessmentSetupUriHandler } from '../assessmentSetupLink';

const extensionId = 'superdriven.ai-developer-tracker';
const workspace = (path: string, scheme = 'file'): vscode.WorkspaceFolder => ({
	uri: vscode.Uri.from({ scheme, path }), name: path.split('/').at(-1)!, index: 0
});

suite('Assessment setup links', () => {
	for (const scheme of ['vscode', 'cursor']) {
		test(`opens setup in ${scheme} only after confirming the local workspace`, async () => {
			const folders = [workspace('/assigned/project')];
			const calls: string[] = [];
			let accepted = false;
			const handler = createAssessmentSetupUriHandler(scheme, extensionId, {
				folders: () => folders,
				confirm: async selected => { assert.deepEqual(selected, folders); calls.push('review'); return accepted; },
				warn: message => assert.fail(message),
				setup: async () => { calls.push('setup'); }
			});
			const link = vscode.Uri.parse(`${scheme}://${extensionId}/setup`);
			await handler.handleUri(link);
			assert.deepEqual(calls, ['review']);
			accepted = true;
			await handler.handleUri(link);
			assert.deepEqual(calls, ['review', 'review', 'setup']);
		});
	}

	test('ignores unexpected paths, editor schemes and caller-supplied parameters', async () => {
		const handler = createAssessmentSetupUriHandler('vscode', extensionId, {
			folders: () => assert.fail('Unexpected URI must not reach workspace selection'),
			confirm: async () => assert.fail(),
			warn: () => assert.fail(),
			setup: async () => assert.fail()
		});
		for (const link of [
			`cursor://${extensionId}/setup`,
			'vscode://other.extension/setup',
			`vscode://${extensionId}/pair`,
			`vscode://${extensionId}/setup?data=synthetic`,
			`vscode://${extensionId}/setup#synthetic`
		]) { await handler.handleUri(vscode.Uri.parse(link)); }
	});

	test('falls back to manual setup in empty, nonlocal and changed windows', async () => {
		let folders = [workspace('/other/project', 'vscode-remote')];
		const warnings: string[] = [];
		const handler = createAssessmentSetupUriHandler('vscode', extensionId, {
			folders: () => folders,
			confirm: async () => { folders = [workspace('/changed/project')]; return true; },
			warn: message => warnings.push(message),
			setup: async () => assert.fail('Setup must not follow a workspace change')
		});
		const link = vscode.Uri.parse(`vscode://${extensionId}/setup`);
		await handler.handleUri(link);
		folders = [];
		await handler.handleUri(link);
		folders = [workspace('/assigned/project')];
		await handler.handleUri(link);
		assert.equal(warnings.length, 3);
		assert.match(warnings[0], /Open the assessment folder/);
		assert.match(warnings[1], /Open the assessment folder/);
		assert.match(warnings[2], /The workspace changed/);
	});

	test('shows a single workspace prompt when the link opens repeatedly', async () => {
		let respond!: (accepted: boolean) => void;
		const confirmation = new Promise<boolean>(resolve => { respond = resolve; });
		let prompts = 0;
		const handler = createAssessmentSetupUriHandler('vscode', extensionId, {
			folders: () => [workspace('/assigned/project')],
			confirm: () => { prompts++; return confirmation; },
			warn: message => assert.fail(message),
			setup: async () => assert.fail('Cancellation must not open setup')
		});
		const link = vscode.Uri.parse(`vscode://${extensionId}/setup`);
		const opening = handler.handleUri(link);
		try {
			await handler.handleUri(link);
			assert.equal(prompts, 1);
		} finally { respond(false); await opening; }
	});
});
