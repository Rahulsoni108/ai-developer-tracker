import * as vscode from 'vscode';

interface AssessmentWorkspacePickerUi {
	folders(): readonly vscode.WorkspaceFolder[] | undefined;
	pick(folders: readonly vscode.WorkspaceFolder[]): Promise<vscode.WorkspaceFolder | undefined>;
	open(folder?: vscode.WorkspaceFolder): Promise<void>;
	warn(message: string): void;
}

export async function openAssessmentFolder(ui: AssessmentWorkspacePickerUi = {
	folders: () => vscode.env.remoteName ? undefined : vscode.workspace.workspaceFolders,
	pick: async folders => (await vscode.window.showQuickPick(
		folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, folder })),
		{ title: 'Open Assessment Folder', placeHolder: 'Choose the assigned folder, then run Set Up Assessment in its new window' }
	))?.folder,
	open: async folder => {
		if (folder) { await vscode.commands.executeCommand('vscode.openFolder', folder.uri, { forceNewWindow: true }); }
		else { await vscode.commands.executeCommand('vscode.openFolder'); }
	},
	warn: message => { void vscode.window.showWarningMessage(message); }
}): Promise<void> {
	const folders = ui.folders() ?? [];
	const localFolders = folders.filter(folder => folder.uri.scheme === 'file');
	try {
		if (folders.length < 2 || !localFolders.length) { await ui.open(); return; }
		const selected = await ui.pick(localFolders);
		if (!selected) { return; }
		const path = selected.uri.toString();
		if (!localFolders.some(folder => folder.uri.toString() === path)
			|| !ui.folders()?.some(folder => folder.uri.toString() === path)) {
			ui.warn('The selected folder is no longer in this workspace. Run Set Up Assessment to choose again.');
			return;
		}
		await ui.open(selected);
	} catch {
		ui.warn('Could not open the assessment folder. Use File → Open Folder to open your assigned project, then run Set Up Assessment.');
	}
}
