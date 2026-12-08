import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { createAssessmentSetupUriHandler } from '../assessmentSetupLink';
import { openAssessmentFolder } from '../assessmentWorkspacePicker';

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
				chooseFolder: async () => assert.fail('Single-folder setup should not open the picker'),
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

	test('a multi-root setup link opens only the selected local folder and leaves pairing in the new window', async () => {
		const assigned = workspace('/assigned/project');
		const unrelated = workspace('/personal/project');
		const remote = workspace('/outside/project', 'vscode-remote');
		const folders = [unrelated, assigned, remote];
		const opened: vscode.WorkspaceFolder[] = [];
		const handler = createAssessmentSetupUriHandler('vscode', extensionId, {
			folders: () => folders,
			confirm: async () => assert.fail('Must not review the full workspace'),
			chooseFolder: () => openAssessmentFolder({
				folders: () => folders,
				pick: async options => { assert.deepEqual(options, [unrelated, assigned]); return assigned; },
				open: async selected => { assert.ok(selected); opened.push(selected); },
				warn: message => assert.fail(message)
			}),
			setup: async () => assert.fail('Must not pair or start from the multi-root window'),
			warn: message => assert.fail(message)
		});
		await handler.handleUri(vscode.Uri.parse(`vscode://${extensionId}/setup`));
		assert.deepEqual(opened, [assigned]);
	});

	test('the folder picker leaves the workspace alone after cancellation or removal of the chosen folder', async () => {
		const assigned = workspace('/assigned/project');
		const unrelated = workspace('/personal/project');
		let folders = [assigned, unrelated];
		let warnings = 0;
		const ui = {
			folders: () => folders,
			open: async () => assert.fail('Must not open a folder without a current selection'),
			warn: () => { warnings++; }
		};
		await openAssessmentFolder({ ...ui, pick: async () => undefined });
		assert.equal(warnings, 0);
		await openAssessmentFolder({ ...ui, pick: async () => { folders = [unrelated]; return assigned; } });
		assert.equal(warnings, 1);
	});

	test('ignores unexpected paths, editor schemes and caller-supplied parameters', async () => {
		const handler = createAssessmentSetupUriHandler('vscode', extensionId, {
			folders: () => assert.fail('Unexpected URI must not reach workspace selection'),
			confirm: async () => assert.fail(),
			chooseFolder: async () => assert.fail(),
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
			chooseFolder: async () => assert.fail(),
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
			chooseFolder: async () => assert.fail(),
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
