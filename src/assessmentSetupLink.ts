import * as vscode from 'vscode';
import { SET_UP_ASSESSMENT_COMMAND } from './assessmentCommands';
import { openAssessmentFolder } from './assessmentWorkspacePicker';

interface AssessmentSetupLinkUi {
	folders(): readonly vscode.WorkspaceFolder[] | undefined;
	confirm(folders: readonly vscode.WorkspaceFolder[]): Promise<boolean>;
	chooseFolder(): Promise<void>;
	warn(message: string): void;
	setup(): Promise<void>;
}

export function createAssessmentSetupUriHandler(scheme: string, extensionId: string, ui: AssessmentSetupLinkUi): vscode.UriHandler {
	let inProgress = false;
	return {
		async handleUri(uri) {
			// The browser link is a fixed entry point. Ignore all caller-supplied data.
			if (inProgress || uri.scheme !== scheme || uri.authority !== extensionId || uri.path !== '/setup' || uri.query || uri.fragment) { return; }
			const folders = ui.folders();
			if (!folders?.some(folder => folder.uri.scheme === 'file')) {
				ui.warn('Open the assessment folder in a local editor window, then run AI Developer Tracker: Set Up Assessment there.');
				return;
			}

			const paths = folders.map(folder => folder.uri.toString());
			inProgress = true;
			try {
				if (folders.length > 1) { await ui.chooseFolder(); return; }
				if (!await ui.confirm(folders)) { return; }
				const current = ui.folders();
				if (current?.length !== paths.length || current.some((folder, index) => folder.uri.toString() !== paths[index])) {
					ui.warn('The workspace changed. Open your assessment folder and run AI Developer Tracker: Set Up Assessment.');
					return;
				}
				await ui.setup();
			} finally { inProgress = false; }
		}
	};
}

export function registerAssessmentSetupLink(extensionId: string): vscode.Disposable {
	const proceed = 'Continue in This Window';
	return vscode.window.registerUriHandler(createAssessmentSetupUriHandler(vscode.env.uriScheme, extensionId, {
		folders: () => vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName ? vscode.workspace.workspaceFolders : undefined,
		chooseFolder: openAssessmentFolder,
		confirm: async folders => (await vscode.window.showInformationMessage('Set up the assessment in this window?', {
			modal: true,
			detail: 'Check that the folders below belong to your assessment. If this is the wrong window, cancel and run Set Up Assessment in the correct window.\n\n'
				+ folders.map(folder => folder.uri.fsPath).join('\n')
		}, proceed)) === proceed,
		warn: message => { void vscode.window.showWarningMessage(message); },
		setup: async () => { await vscode.commands.executeCommand(SET_UP_ASSESSMENT_COMMAND); }
	}));
}
