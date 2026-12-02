import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { verifyNativeIdeStorage, type NativeIdeWorkspaceTarget } from './nativeIdeWorkspace';

export interface CopilotDiscoveryOptions {
	appName: string;
	/** The workspace storage directory from this editor window's extension context. */
	workspaceStorageDir?: string;
}

export type CopilotDiscoveryResult =
	| { status: 'ready'; workspaceId: string; chatSessionsDir: string }
	| { status: 'chat_sessions_missing'; workspaceId: string }
	| { status: 'not_vscode' | 'storage_unavailable' | 'workspace_unverified' };

export function isCopilotHost(appName: string): boolean {
	return /^Visual Studio Code(?: - Insiders)?$/i.test(appName);
}

export async function discoverCopilotWorkspace(
	workspace: string | NativeIdeWorkspaceTarget,
	{ appName, workspaceStorageDir }: CopilotDiscoveryOptions
): Promise<CopilotDiscoveryResult> {
	if (!isCopilotHost(appName)) { return { status: 'not_vscode' }; }

	if (!workspaceStorageDir) { return { status: 'storage_unavailable' }; }
	const target = typeof workspace === 'string' ? { kind: 'folder' as const, path: workspace } : workspace;
	const status = await verifyNativeIdeStorage(workspaceStorageDir, target);
	if (status !== 'ready') { return { status }; }

	const workspaceId = basename(workspaceStorageDir);
	const chatSessionsDir = join(workspaceStorageDir, 'chatSessions');
	try {
		return (await lstat(chatSessionsDir)).isDirectory()
			? { status: 'ready', workspaceId, chatSessionsDir }
			: { status: 'storage_unavailable' };
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT'
			? { status: 'chat_sessions_missing', workspaceId }
			: { status: 'storage_unavailable' };
	}
}
