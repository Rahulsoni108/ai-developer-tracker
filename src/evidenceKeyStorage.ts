import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import type { SecretStorage } from 'vscode';
import { isUuid } from './eventSchema';
import { EvidenceEncryptionError, type EncryptionKeys, type EncryptionRequirements } from './evidenceEncryption';

export const EVIDENCE_KEY_SECRET = 'ai-developer-tracker.evidence-keyring.v1';
export type EvidenceSecretStorage = Pick<SecretStorage, 'get' | 'store'>;
export interface LegacyEvidenceKeySource {
	read(): Promise<unknown>;
	removeIfUnchanged?(value: string): Promise<void>;
}
interface StoredKeyring { version: 1; activeKeyId: string; keys: { keyId: string; key: string }[] }
const MAX_KEYRING_BYTES = 16384;
let provisioning: Promise<void> = Promise.resolve();

function parse(value: string): StoredKeyring {
	try {
		if (Buffer.byteLength(value) > MAX_KEYRING_BYTES) { throw new Error(); }
		const ring = JSON.parse(value) as StoredKeyring;
		if (!ring || Object.keys(ring).some(key => !['version', 'activeKeyId', 'keys'].includes(key)) || ring.version !== 1 || !isUuid(ring.activeKeyId)
			|| !Array.isArray(ring.keys) || !ring.keys.length || ring.keys.length > 32) { throw new Error(); }
		const ids = new Set<string>();
		for (const entry of ring.keys) {
			if (!entry || Object.keys(entry).length !== 2 || !isUuid(entry.keyId) || ids.has(entry.keyId) || typeof entry.key !== 'string'
				|| !/^[A-Za-z0-9+/]{43}=$/.test(entry.key)) { throw new Error(); }
			const bytes = Buffer.from(entry.key, 'base64');
			try { if (bytes.length !== 32 || bytes.toString('base64') !== entry.key) { throw new Error(); } } finally { bytes.fill(0); }
			ids.add(entry.keyId);
		}
		if (!ids.has(ring.activeKeyId)) { throw new Error(); }
		return ring;
	} catch { throw new EvidenceEncryptionError('key_invalid'); }
}

export function legacyEvidenceKeyFile(path: string, owned: boolean): LegacyEvidenceKeySource {
	const read = async (): Promise<string | undefined> => {
		const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
			if (error.code === 'ENOENT') { return undefined; }
			throw error;
		});
		if (!handle) { return undefined; }
		const buffer = Buffer.alloc(MAX_KEYRING_BYTES + 1);
		try {
			if (!(await handle.stat()).isFile()) { throw new Error(); }
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
			if (bytesRead > MAX_KEYRING_BYTES) { throw new Error(); }
			return buffer.toString('utf8', 0, bytesRead);
		} finally { buffer.fill(0); await handle.close(); }
	};
	return { read, ...(owned ? { removeIfUnchanged: async (value: string) => {
		if (await read() === value) { await unlink(path); }
	} } : {}) };
}

function containsKeys(ring: StoredKeyring, keys: StoredKeyring['keys']): boolean {
	return keys.every(entry => ring.keys.some(candidate => candidate.keyId === entry.keyId && candidate.key === entry.key));
}

/** SecretStorage stays on the host; only transferable key bytes cross the private worker channel. */
export async function supplyEvidenceKeys(secrets: EvidenceSecretStorage | undefined, requirements: EncryptionRequirements): Promise<EncryptionKeys> {
	return (await prepareEvidenceKeys(secrets, requirements)).keys;
}

export function prepareEvidenceKeys(secrets: EvidenceSecretStorage | undefined, requirements: EncryptionRequirements, legacy: readonly LegacyEvidenceKeySource[] = []):
	Promise<{ keys: EncryptionKeys; finishMigration?: () => Promise<number> }> {
	const supplying = provisioning.then(async () => {
		try {
			if (!secrets || requirements.keyIds.length > 32 || requirements.keyIds.some(id => !isUuid(id))) { throw new EvidenceEncryptionError('key_storage_unavailable'); }
			let stored = await secrets.get(EVIDENCE_KEY_SECRET);
			let migrated = false;
			const candidates: { source: LegacyEvidenceKeySource; value: string; ring: StoredKeyring }[] = [];
			let unreadable = 0;
			for (const source of legacy) {
				try {
					const value = await source.read();
					if (value === undefined) { continue; }
					if (typeof value !== 'string') { throw new Error(); }
					candidates.push({ source, value, ring: parse(value) });
				} catch { if (source.removeIfUnchanged) { unreadable++; } }
			}
			if (stored === undefined) {
				if (requirements.keyIds.length) {
					const matching = candidates.filter(({ ring }) => requirements.keyIds.every(id => ring.keys.some(key => key.keyId === id)));
					const match = matching[0];
					if (!match) { throw new EvidenceEncryptionError('key_missing'); }
					if (matching.some(({ ring }) => !containsKeys(match.ring, ring.keys) || !containsKeys(ring, match.ring.keys))) {
						throw new EvidenceEncryptionError('key_invalid');
					}
					stored = match.value;
					migrated = true;
				} else {
					const bytes = randomBytes(32); const id = randomUUID();
					try { stored = JSON.stringify({ version: 1, activeKeyId: id, keys: [{ keyId: id, key: bytes.toString('base64') }] } satisfies StoredKeyring); }
					finally { bytes.fill(0); }
					await secrets.store(EVIDENCE_KEY_SECRET, stored);
					if (await secrets.get(EVIDENCE_KEY_SECRET) !== stored) { throw new EvidenceEncryptionError('key_storage_unavailable'); }
				}
			}
			const ring = parse(stored);
			if (requirements.keyIds.some(id => !ring.keys.some(key => key.keyId === id))) { throw new EvidenceEncryptionError('key_missing'); }
			const keys = { activeKeyId: ring.activeKeyId, keys: ring.keys.map(entry => {
				const bytes = Buffer.from(entry.key, 'base64'); const transfer = new ArrayBuffer(32);
				new Uint8Array(transfer).set(bytes); bytes.fill(0);
				return { keyId: entry.keyId, bytes: transfer };
			}) };
			const finishMigration = candidates.length || unreadable ? async () => {
				const finishing = provisioning.then(async () => {
					try {
						const current = await secrets.get(EVIDENCE_KEY_SECRET);
						if (migrated && current === undefined) { await secrets.store(EVIDENCE_KEY_SECRET, stored); }
						const secure = await secrets.get(EVIDENCE_KEY_SECRET);
						if (secure === undefined || !containsKeys(parse(secure), ring.keys)) { throw new Error(); }
						let failures = unreadable;
						for (const { source, value, ring: copy } of candidates) {
							if (!source.removeIfUnchanged) { continue; }
							if (!containsKeys(ring, copy.keys)) { failures++; continue; }
							try { await source.removeIfUnchanged(value); } catch { failures++; }
						}
						return failures;
					} catch { throw new EvidenceEncryptionError('key_storage_unavailable'); }
				});
				provisioning = finishing.then(() => {}, () => {});
				return finishing;
			} : undefined;
			return { keys, finishMigration };
		} catch (error) { throw error instanceof EvidenceEncryptionError ? error : new EvidenceEncryptionError('key_storage_unavailable'); }
	});
	provisioning = supplying.then(() => {}, () => {});
	return supplying;
}
