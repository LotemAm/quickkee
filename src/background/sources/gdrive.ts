import type { CloudProvider, RemoteFile, UploadResult } from './cloudProvider';
import { getGoogleAccessToken } from './googleOAuth';
import { CloudPermanentError, gdriveFailure } from './cloudErrors';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

export class GDriveProvider implements CloudProvider {
  readonly id = 'gdrive' as const;
  constructor(private getToken: () => Promise<string> = () => getGoogleAccessToken()) {}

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
    const q = encodeURIComponent("trashed = false and mimeType != 'application/vnd.google-apps.folder'");
    const url = `${API}/files?q=${q}&fields=${encodeURIComponent('nextPageToken,files(id,name,headRevisionId)')}`;
    const files: RemoteFile[] = [];
    let pageToken: string | undefined;
    while (true) {
      const headers = await this.authHeader();
      try {
        const res = await fetch(`${url}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, { headers });
        if (!res.ok) throw new Error('gdriveList');
        const data = await res.json() as {
          files: { id: string; name: string; headRevisionId?: string }[];
          nextPageToken?: string;
        };
        if (!data || !Array.isArray(data.files)
          || (data.nextPageToken !== undefined && typeof data.nextPageToken !== 'string')) {
          throw new Error('gdriveList');
        }
        for (const file of data.files) {
          if (!file || typeof file.id !== 'string' || !file.id || typeof file.name !== 'string'
            || (file.headRevisionId !== undefined && typeof file.headRevisionId !== 'string')) {
            throw new Error('gdriveList');
          }
          files.push({ fileId: file.id, name: file.name, rev: file.headRevisionId ?? '' });
        }
        if (!data.nextPageToken) return files;
        pageToken = data.nextPageToken;
      } catch {
        throw new Error('gdriveList');
      }
    }
  }

  async getRevision(fileId: string): Promise<string> {
    const res = await fetch(`${API}/files/${fileId}?fields=headRevisionId`, {
      headers: await this.authHeader(), cache: 'no-store',
    });
    if (!res.ok) {
      const problem = await gdriveFailure(res);
      throw problem ? new CloudPermanentError(problem) : new Error('gdriveMetadata');
    }
    const data = await res.json() as { headRevisionId?: unknown } | null;
    if (typeof data?.headRevisionId !== 'string' || !data.headRevisionId) throw new Error('gdriveMetadata');
    return data.headRevisionId;
  }

  async download(fileId: string): Promise<{ bytes: ArrayBuffer; rev: string }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.getRevision(fileId);
      const res = await fetch(`${API}/files/${fileId}?alt=media`, {
        headers: await this.authHeader(), cache: 'no-store',
      });
      if (!res.ok) {
        const problem = await gdriveFailure(res);
        throw problem ? new CloudPermanentError(problem) : new Error('gdriveDownload');
      }
      const bytes = await res.arrayBuffer();
      const after = await this.getRevision(fileId);
      if (before === after) return { bytes, rev: after };
      // Discard bytes read across a revision change and retry the complete download.
    }
    throw new Error('gdriveDownloadChanged');
  }

  async upload(fileId: string, bytes: ArrayBuffer, basedOnRev: string): Promise<UploadResult> {
    // Drive has no conditional-write header; guard by re-checking the head revision.
    // Residual race: this is check-then-act, not atomic. A remote push landing between
    // getRevision and the PATCH below is overwritten silently (lost *remote* update, never
    // local). Inherent to the Drive media API; narrower than Dropbox's server-side update:rev.
    const current = await this.getRevision(fileId);
    if (current !== basedOnRev) return { ok: false, conflict: true };
    const res = await fetch(`${UPLOAD}/files/${fileId}?uploadType=media&fields=headRevisionId`, {
      method: 'PATCH',
      headers: { ...(await this.authHeader()), 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    if (!res.ok) {
      const problem = await gdriveFailure(res);
      throw problem ? new CloudPermanentError(problem) : new Error('gdriveUpload');
    }
    const data = await res.json() as { headRevisionId: string };
    return { ok: true, rev: data.headRevisionId };
  }

  async createFile(name: string, bytes: ArrayBuffer): Promise<RemoteFile> {
    const boundary = `quickkee-${crypto.randomUUID()}`;
    const body = new Blob([
      `--${boundary}\r\n`,
      'Content-Type: application/json; charset=UTF-8\r\n\r\n',
      JSON.stringify({ name }),
      `\r\n--${boundary}\r\n`,
      'Content-Type: application/octet-stream\r\n\r\n',
      bytes,
      `\r\n--${boundary}--`,
    ]);
    const res = await fetch(`${UPLOAD}/files?uploadType=multipart&fields=id,name,headRevisionId`, {
      method: 'POST',
      headers: { ...(await this.authHeader()), 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    if (!res.ok) throw new Error('gdriveCreate');
    const data = await res.json() as { id?: unknown; name?: unknown; headRevisionId?: unknown };
    if (typeof data.id !== 'string' || typeof data.name !== 'string' || typeof data.headRevisionId !== 'string') {
      throw new Error('gdriveCreate');
    }
    return { fileId: data.id, name: data.name, rev: data.headRevisionId };
  }
}
