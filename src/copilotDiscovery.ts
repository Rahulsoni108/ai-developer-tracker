import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
	workspacePath: string,
	{ appName, workspaceStorageDir }: CopilotDiscoveryOptions
): Promise<CopilotDiscoveryResult> {
	if (!isCopilotHost(appName)) { return { status: 'not_vscode' }; }

	if (!workspaceStorageDir || !isAbsolute(workspaceStorageDir) || basename(dirname(workspaceStorageDir)) !== 'workspaceStorage') {
		return { status: 'storage_unavailable' };
	}
	const workspaceId = basename(workspaceStorageDir);
	if (!/^[a-f0-9]{32}$/.test(workspaceId)) { return { status: 'storage_unavailable' }; }

	// The host provides the exact store. A matching project in a different store is insufficient.
	try {
		if (await realpath(workspaceStorageDir) !== resolve(workspaceStorageDir)) { return { status: 'storage_unavailable' }; }
		const metadataPath = join(workspaceStorageDir, 'workspace.json');
		const metadata = await lstat(metadataPath);
		if (!metadata.isFile()) { return { status: 'workspace_unverified' }; }
		const { folder } = JSON.parse(await readFile(metadataPath, 'utf8')) as { folder?: unknown };
		if (typeof folder !== 'string') { return { status: 'workspace_unverified' }; }
		const uri = new URL(folder);
		if (uri.protocol !== 'file:' || uri.host || uri.search || uri.hash
			|| await realpath(fileURLToPath(uri)) !== await realpath(workspacePath)) {
			return { status: 'workspace_unverified' };
		}
	} catch {
		return { status: 'workspace_unverified' };
	}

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
