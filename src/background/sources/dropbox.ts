import type { CloudProvider, RemoteFile, UploadResult } from './cloudProvider';
import { getAccessToken, DROPBOX_OAUTH } from './oauth';
import { CloudPermanentError, dropboxFailure } from './cloudErrors';

const API = 'https://api.dropboxapi.com/2';
const CONTENT = 'https://content.dropboxapi.com/2';

export class DropboxProvider implements CloudProvider {
  readonly id = 'dropbox' as const;
  constructor(private getToken: () => Promise<string> = () => getAccessToken(DROPBOX_OAUTH)) {}

  private async authHeader(): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${await this.getToken()}` };
  }

  async auth(): Promise<void> { await this.getToken(); }

  async listKdbxFiles(): Promise<RemoteFile[]> {
    return (await this.listFiles()).filter(file => file.name.toLowerCase().endsWith('.kdbx'));
  }

  async listKeyFiles(): Promise<RemoteFile[]> {
    return (await this.listFiles()).filter(file => file.name.toLowerCase().endsWith('.key'));
  }

  private async listFiles(): Promise<RemoteFile[]> {
    const files: RemoteFile[] = [];
    let cursor: string | undefined;
    while (true) {
      const headers = { ...(await this.authHeader()), 'Content-Type': 'application/json' };
      try {
        const res = await fetch(`${API}/files/list_folder${cursor ? '/continue' : ''}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(cursor ? { cursor } : { path: '', recursive: true }),
        });
        if (!res.ok) throw new Error('dropboxList');
        const data = await res.json() as {
          entries: { '.tag': string; id: string; name: string; rev?: string }[];
          has_more: boolean;
          cursor?: string;
        };
        if (!data || !Array.isArray(data.entries) || typeof data.has_more !== 'boolean'
          || (data.has_more && (typeof data.cursor !== 'string' || !data.cursor))) {
          throw new Error('dropboxList');
        }
        for (const entry of data.entries) {
          if (!entry || !['file', 'folder', 'deleted'].includes(entry['.tag']) || typeof entry.name !== 'string') {
            throw new Error('dropboxList');
          }
          if (entry['.tag'] !== 'file') continue;
          if (typeof entry.id !== 'string' || !entry.id || (entry.rev !== undefined && typeof entry.rev !== 'string')) {
            throw new Error('dropboxList');
          }
          files.push({ fileId: entry.id, name: entry.name, rev: entry.rev ?? '' });
        }
        if (!data.has_more) return files;
        cursor = data.cursor;
      } catch {
        throw new Error('dropboxList');
      }
    }
  }

  async getRevision(fileId: string): Promise<string> {
    const res = await fetch(`${API}/files/get_metadata`, {
      method: 'POST',
      headers: { ...(await this.authHeader()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: fileId }),
    });
    if (!res.ok) {
      const problem = await dropboxFailure(res);
      throw problem ? new CloudPermanentError(problem) : new Error('dropboxMetadata');
    }
    const data = await res.json() as { rev: string };
    return data.rev;
  }

  async download(fileId: string): Promise<{ bytes: ArrayBuffer; rev: string }> {
    const res = await fetch(`${CONTENT}/files/download`, {
      method: 'POST',
      headers: { ...(await this.authHeader()), 'Dropbox-API-Arg': JSON.stringify({ path: fileId }) },
    });
    if (!res.ok) {
      const problem = await dropboxFailure(res);
      throw problem ? new CloudPermanentError(problem) : new Error('dropboxDownload');
    }
    const meta = JSON.parse(res.headers.get('Dropbox-API-Result') ?? '{}') as { rev: string };
    const bytes = await res.arrayBuffer();
    return { bytes, rev: meta.rev };
  }

  async upload(fileId: string, bytes: ArrayBuffer, basedOnRev: string): Promise<UploadResult> {
    const res = await fetch(`${CONTENT}/files/upload`, {
      method: 'POST',
      headers: {
        ...(await this.authHeader()),
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': JSON.stringify({
          path: fileId, mode: { '.tag': 'update', update: basedOnRev }, mute: true,
        }),
      },
      body: bytes,
    });
    if (res.status === 409) return { ok: false, conflict: true };
    if (!res.ok) {
      const problem = await dropboxFailure(res);
      throw problem ? new CloudPermanentError(problem) : new Error('dropboxUpload');
    }
    const data = await res.json() as { rev: string };
    return { ok: true, rev: data.rev };
  }

  async createFile(name: string, bytes: ArrayBuffer): Promise<RemoteFile> {
    const res = await fetch(`${CONTENT}/files/upload`, {
      method: 'POST',
      headers: {
        ...(await this.authHeader()),
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': JSON.stringify({ path: `/${name}`, mode: 'add', autorename: false, mute: true }),
      },
      body: bytes,
    });
    if (!res.ok) throw new Error('dropboxCreate');
    const data = await res.json() as { id?: unknown; name?: unknown; rev?: unknown };
    if (typeof data.id !== 'string' || typeof data.name !== 'string' || typeof data.rev !== 'string') {
      throw new Error('dropboxCreate');
    }
    return { fileId: data.id, name: data.name, rev: data.rev };
  }
}
