import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { AssessmentApiError, type AssessmentTaskBrief } from './assessmentApiClient';
import type { AssessmentController } from './assessmentController';

function escapeText(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function taskBriefHtml(brief: AssessmentTaskBrief): string {
	const nonce = randomUUID();
	const specification = brief.specification;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'">
<title>Assessment Task Brief</title>
<style nonce="${nonce}">
	body { font: var(--vscode-font-size) var(--vscode-font-family); }
	main { max-width: 46rem; margin: 2rem auto; padding: 0 1rem; overflow-wrap: anywhere; }
	h1 { font-size: 1.6em; }
	h2 { font-size: 1.1em; margin-top: 1.5rem; }
	pre { font: inherit; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
	.version { color: var(--vscode-descriptionForeground); }
</style>
</head>
<body><main>
<h1>${escapeText(brief.title)}</h1>
<p class="version">Assigned version ${brief.versionNumber}</p>
${specification ? `<h2>Requirements</h2><pre>${escapeText(specification.requirements)}</pre>
<h2>Acceptance criteria</h2><pre>${escapeText(specification.acceptanceCriteria)}</pre>`
		: brief.readme ? `<h2>Starter README</h2><pre>${escapeText(brief.readme)}</pre>`
			: '<p>Task instructions are unavailable for this version. Open your original invitation or contact your assessment organizer.</p>'}
</main></body>
</html>`;
}

export function createAssessmentTaskBriefView(controller: Pick<AssessmentController, 'canViewTaskBrief' | 'viewTaskBrief' | 'observeView'>) {
	let panel: vscode.WebviewPanel | undefined;
	let pending: AbortController | undefined;
	const close = () => {
		pending?.abort(); pending = undefined;
		const opened = panel; panel = undefined;
		opened?.dispose();
	};
	const watch = controller.observeView(() => { if (!controller.canViewTaskBrief) { close(); } });

	async function show(): Promise<void> {
		if (!controller.canViewTaskBrief) {
			void vscode.window.showInformationMessage('View Task Brief is available during an active paired assessment.');
			return;
		}
		if (pending) { return; }
		const request = new AbortController();
		pending = request;
		try {
			const brief = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Opening assessment task brief' },
				() => controller.viewTaskBrief(request.signal));
			if (pending !== request || !controller.canViewTaskBrief) { return; }
			if (!panel) {
				const opened = vscode.window.createWebviewPanel('aiDeveloperTrackerTaskBrief', 'Assessment Task Brief', vscode.ViewColumn.Active,
					{ enableScripts: false, localResourceRoots: [] });
				panel = opened;
				opened.onDidDispose(() => { if (panel === opened) { panel = undefined; pending?.abort(); pending = undefined; } });
			}
			panel.webview.html = taskBriefHtml(brief);
			panel.reveal();
		} catch (error) {
			if (request.signal.aborted || error instanceof AssessmentApiError && error.code === 'cancelled') { return; }
			close();
			void vscode.window.showWarningMessage('Could not open the assigned task brief. Try again or open your original assessment invitation.');
		} finally {
			if (pending === request) { pending = undefined; }
		}
	}

	return { show, dispose: () => { watch.dispose(); close(); } };
}
