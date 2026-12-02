import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Uri } from 'vscode';

type WorkspaceUri = Pick<Uri, 'scheme' | 'authority' | 'fsPath' | 'toString'>;
interface NativeIdeFolder { name: string; uri: WorkspaceUri }

export interface NativeIdeWorkspaceTarget {
	kind: 'folder' | 'workspace';
	path: string;
}

interface NativeIdeWorkspace {
	key: string;
	store: string;
	target: NativeIdeWorkspaceTarget;
	folders: readonly NativeIdeFolder[];
}

function validStore(store: string): boolean {
	return isAbsolute(store) && basename(dirname(store)) === 'workspaceStorage' && /^[a-f0-9]{32}$/.test(basename(store));
}

export function resolveNativeIdeWorkspace(
	storageUri: WorkspaceUri | undefined, workspaceFile: WorkspaceUri | undefined, folders: readonly NativeIdeFolder[] | undefined
): NativeIdeWorkspace | undefined {
	if (!storageUri || !['file', 'vscode-userdata'].includes(storageUri.scheme) || storageUri.authority
		|| !folders?.length || folders.some(folder => folder.uri.scheme !== 'file' || folder.uri.authority)
		|| (workspaceFile ? workspaceFile.scheme !== 'file' || !!workspaceFile.authority : folders.length !== 1)) {
		return undefined;
	}
	const store = dirname(storageUri.fsPath);
	if (!validStore(store)) { return undefined; }

	const uri = workspaceFile ?? folders[0].uri;
	const target: NativeIdeWorkspaceTarget = { kind: workspaceFile ? 'workspace' : 'folder', path: uri.fsPath };
	const key = JSON.stringify([store, target.kind, uri.toString(), folders.map(folder => folder.uri.toString()).sort()]);
	return { key, store, target, folders: [...folders] };
}

export async function verifyNativeIdeStorage(
	store: string | undefined, target: NativeIdeWorkspaceTarget
): Promise<'ready' | 'storage_unavailable' | 'workspace_unverified'> {
	if (!store || !validStore(store)) { return 'storage_unavailable'; }
	try {
		if (await realpath(store) !== resolve(store)) { return 'storage_unavailable'; }
		const metadataPath = join(store, 'workspace.json');
		if (!(await lstat(metadataPath)).isFile()) { return 'workspace_unverified'; }
		const metadata = JSON.parse(await readFile(metadataPath, 'utf8')) as Record<string, unknown>;
		const location = metadata[target.kind];
		if (typeof location !== 'string') { return 'workspace_unverified'; }
		const uri = new URL(location);
		return uri.protocol === 'file:' && !uri.host && !uri.search && !uri.hash
			&& await realpath(fileURLToPath(uri)) === await realpath(target.path) ? 'ready' : 'workspace_unverified';
	} catch {
		return 'workspace_unverified';
	}
}
