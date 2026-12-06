// Google Drive API v3 + Google Identity Services (GIS) helper for Iqra Desk

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  webViewLink?: string;
  thumbnailLink?: string;
}

const TOKEN_STORAGE_KEY = 'iqra_gdrive_token_v1';
const REFRESH_TOKEN_STORAGE_KEY = 'iqra_gdrive_refresh_token_v1';
const CLIENT_ID_STORAGE_KEY = 'iqra_gdrive_client_id_v1';
const DRIVE_CONNECTED_KEY = 'iqra_gdrive_connected_v1';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const FOLDER_NAME = 'Iqra Desk';

interface StoredToken {
  accessToken: string;
  expiresAt: number;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (resp: {
              access_token?: string;
              expires_in?: number;
              error?: string;
            }) => void;
          }) => {
            requestAccessToken: (opts?: { prompt?: string }) => void;
          };
          initCodeClient?: (config: {
            client_id: string;
            scope: string;
            ux_mode: 'popup' | 'redirect';
            access_type?: 'offline' | 'online';
            prompt?: string;
            callback: (resp: { code?: string; error?: string }) => void;
          }) => {
            requestCode: () => void;
          };
        };
      };
    };
  }
}

export function getGoogleClientId(): string {
  const envId = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim();
  if (envId) return envId;
  try {
    return localStorage.getItem(CLIENT_ID_STORAGE_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

export function saveGoogleClientId(clientId: string): void {
  try {
    const trimmed = clientId.trim();
    if (trimmed) localStorage.setItem(CLIENT_ID_STORAGE_KEY, trimmed);
    else localStorage.removeItem(CLIENT_ID_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function getCachedDriveToken(): string | null {
  try {
    const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredToken;
    if (parsed.accessToken && Date.now() < parsed.expiresAt - 30_000) {
      return parsed.accessToken;
    }
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    return null;
  } catch {
    return null;
  }
}

export function getStoredRefreshToken(): string | null {
  try {
    return localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export function wasDriveConnected(): boolean {
  try {
    return localStorage.getItem(DRIVE_CONNECTED_KEY) === '1';
  } catch {
    return false;
  }
}

function saveDriveSession(accessToken: string, expiresInSec: number, refreshToken?: string): void {
  try {
    localStorage.setItem(
      TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken,
        expiresAt: Date.now() + expiresInSec * 1000,
      } satisfies StoredToken)
    );
    localStorage.setItem(DRIVE_CONNECTED_KEY, '1');
    if (refreshToken?.trim()) {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, refreshToken.trim());
    }
  } catch {
    // ignore
  }
}

export function clearDriveToken(explicitDisconnect = false): void {
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    if (explicitDisconnect) {
      localStorage.removeItem(REFRESH_TOKEN_STORAGE_KEY);
      localStorage.removeItem(DRIVE_CONNECTED_KEY);
    }
  } catch {
    // ignore
  }
}

async function isServerOAuthConfigured(): Promise<{ configured: boolean; hasServerRefreshToken: boolean }> {
  try {
    const res = await fetch('/api/drive-auth', { method: 'GET' });
    if (!res.ok) return { configured: false, hasServerRefreshToken: false };
    return (await res.json()) as { configured: boolean; hasServerRefreshToken: boolean };
  } catch {
    return { configured: false, hasServerRefreshToken: false };
  }
}

export async function requestDriveToken(clientId: string): Promise<string> {
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    throw new Error('Google Sign-In script is still loading. Please try again in a second.');
  }

  // Prefer permanent offline OAuth code exchange when GOOGLE_CLIENT_SECRET is configured on server
  const serverStatus = await isServerOAuthConfigured();
  if (serverStatus.configured && oauth2.initCodeClient) {
    const hasRefresh = Boolean(getStoredRefreshToken());
    const code = await new Promise<string>((resolve, reject) => {
      const codeClient = oauth2.initCodeClient!({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        ux_mode: 'popup',
        access_type: 'offline',
        prompt: hasRefresh ? '' : 'consent',
        callback: (resp) => {
          if (resp.error || !resp.code) {
            reject(new Error(resp.error || 'Google Drive authorization was cancelled.'));
            return;
          }
          resolve(resp.code);
        },
      });
      codeClient.requestCode();
    });

    const exchangeRes = await fetch('/api/drive-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'exchange',
        code,
        clientId,
        redirectUri: 'postmessage',
      }),
    });
    const exchangeData = (await exchangeRes.json()) as {
      accessToken?: string;
      expiresIn?: number;
      refreshToken?: string;
      error?: string;
    };
    if (!exchangeRes.ok || !exchangeData.accessToken) {
      throw new Error(exchangeData.error || 'Failed to complete Google Drive sign-in.');
    }
    saveDriveSession(
      exchangeData.accessToken,
      exchangeData.expiresIn ?? 3600,
      exchangeData.refreshToken
    );
    return exchangeData.accessToken;
  }

  // Fallback to browser-only GIS token client when server secret is not yet set
  return new Promise((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error || 'Google Drive authorization was cancelled.'));
          return;
        }
        saveDriveSession(resp.access_token, resp.expires_in ?? 3600);
        resolve(resp.access_token);
      },
    });
    client.requestAccessToken({ prompt: '' });
  });
}

/**
 * Silently refreshes an expired Google Drive access token using the backend
 * /api/drive-auth refresh-token endpoint (pure fetch, no browser popups).
 */
export async function refreshDriveTokenSilently(clientId?: string): Promise<string | null> {
  const cached = getCachedDriveToken();
  if (cached) return cached;

  const refreshToken = getStoredRefreshToken();
  const cid = clientId?.trim() || getGoogleClientId();

  try {
    const res = await fetch('/api/drive-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'refresh',
        refreshToken: refreshToken || undefined,
        clientId: cid || undefined,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      accessToken?: string;
      expiresIn?: number;
      needsReauth?: boolean;
      needsClientSecret?: boolean;
    };
    if (data.accessToken) {
      saveDriveSession(data.accessToken, data.expiresIn ?? 3600);
      return data.accessToken;
    }
    return null;
  } catch {
    return null;
  }
}

async function driveFetch<T>(url: string, token: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    if (res.status === 401) clearDriveToken();
    const text = await res.text();
    throw new Error(`Drive API error (${res.status}): ${text.slice(0, 180)}`);
  }
  return (await res.json()) as T;
}

export async function findOrCreateIqraFolder(token: string): Promise<string> {
  const q = encodeURIComponent(
    `name = '${FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );
  const search = await driveFetch<{ files: { id: string }[] }>(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`,
    token
  );
  if (search.files.length > 0) {
    return search.files[0].id;
  }
  const created = await driveFetch<{ id: string }>(
    'https://www.googleapis.com/drive/v3/files',
    token,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    }
  );
  return created.id;
}

export async function listDriveFiles(token: string, folderId: string): Promise<DriveFileItem[]> {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent(
    'files(id,name,mimeType,size,modifiedTime,webViewLink,thumbnailLink)'
  );
  const data = await driveFetch<{ files: DriveFileItem[] }>(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&orderBy=modifiedTime desc&pageSize=100`,
    token
  );
  return data.files ?? [];
}

function getTargetGoogleMime(file: File): string | null {
  const lower = file.name.toLowerCase();
  if (
    lower.endsWith('.docx') ||
    lower.endsWith('.doc') ||
    file.type.includes('wordprocessingml') ||
    file.type === 'application/msword'
  ) {
    return 'application/vnd.google-apps.document';
  }
  if (
    lower.endsWith('.xlsx') ||
    lower.endsWith('.xls') ||
    lower.endsWith('.csv') ||
    file.type.includes('spreadsheetml') ||
    file.type === 'text/csv'
  ) {
    return 'application/vnd.google-apps.spreadsheet';
  }
  if (
    lower.endsWith('.pptx') ||
    lower.endsWith('.ppt') ||
    file.type.includes('presentationml')
  ) {
    return 'application/vnd.google-apps.presentation';
  }
  return null;
}

export async function uploadToDrive(
  token: string,
  folderId: string,
  file: File,
  convertEditable = true
): Promise<DriveFileItem> {
  const targetGoogleMime = convertEditable ? getTargetGoogleMime(file) : null;
  const metadata: Record<string, unknown> = {
    name: targetGoogleMime ? file.name.replace(/\.[^.]+$/, '') : file.name,
    parents: [folderId],
  };
  if (targetGoogleMime) {
    metadata.mimeType = targetGoogleMime;
  }

  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' })
  );
  form.append('file', file);

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,webViewLink',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    }
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Upload failed (${res.status}): ${text.slice(0, 180)}`);
  }
  return (await res.json()) as DriveFileItem;
}

export async function createBlankGoogleFile(
  token: string,
  folderId: string,
  name: string,
  kind: 'doc' | 'sheet'
): Promise<DriveFileItem> {
  const mimeType =
    kind === 'doc'
      ? 'application/vnd.google-apps.document'
      : 'application/vnd.google-apps.spreadsheet';
  return driveFetch<DriveFileItem>(
    'https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType,size,modifiedTime,webViewLink',
    token,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: name.trim() || (kind === 'doc' ? 'Untitled Doc' : 'Untitled Sheet'),
        mimeType,
        parents: [folderId],
      }),
    }
  );
}

export async function trashDriveFile(token: string, fileId: string): Promise<void> {
  await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  });
}

export async function renameDriveFile(
  token: string,
  fileId: string,
  newName: string
): Promise<DriveFileItem> {
  return driveFetch<DriveFileItem>(
    `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,mimeType,size,modifiedTime,webViewLink`,
    token,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newName.trim() }),
    }
  );
}

export function getDriveEmbedUrl(file: DriveFileItem): string {
  switch (file.mimeType) {
    case 'application/vnd.google-apps.document':
      return `https://docs.google.com/document/d/${file.id}/edit?embedded=true`;
    case 'application/vnd.google-apps.spreadsheet':
      return `https://docs.google.com/spreadsheets/d/${file.id}/edit?embedded=true`;
    case 'application/vnd.google-apps.presentation':
      return `https://docs.google.com/presentation/d/${file.id}/edit?embedded=true`;
    default:
      return `https://drive.google.com/file/d/${file.id}/preview`;
  }
}

export function isEditableGoogleFile(mimeType: string): boolean {
  return (
    mimeType === 'application/vnd.google-apps.document' ||
    mimeType === 'application/vnd.google-apps.spreadsheet' ||
    mimeType === 'application/vnd.google-apps.presentation'
  );
}

export interface DriveSavedNoteResource {
  kind: 'Bookmark' | 'Video' | 'Snippet';
  title: string;
  url?: string;
  content?: string;
  tags?: string[];
}

export async function uploadJsonResourceToDrive(
  token: string,
  folderId: string,
  resource: DriveSavedNoteResource
): Promise<DriveFileItem> {
  const safeName = resource.title.replace(/[/\\?%*:|"<>]/g, '-').trim() || 'resource';
  const file = new File(
    [JSON.stringify(resource, null, 2)],
    `${safeName}.iqra.json`,
    { type: 'application/json' }
  );
  return uploadToDrive(token, folderId, file, false);
}

export async function fetchDriveFileJson<T>(token: string, fileId: string): Promise<T> {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) {
    throw new Error(`Failed to read file (${res.status})`);
  }
  return (await res.json()) as T;
}

export async function createDriveSubfolder(
  token: string,
  parentFolderId: string,
  name: string
): Promise<DriveFileItem> {
  return driveFetch<DriveFileItem>(
    'https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType,modifiedTime,webViewLink',
    token,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: name.trim(),
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentFolderId],
      }),
    }
  );
}

export async function moveDriveFileToFolder(
  token: string,
  fileId: string,
  targetFolderId: string,
  currentParentId: string
): Promise<DriveFileItem> {
  const params = new URLSearchParams({
    addParents: targetFolderId,
    removeParents: currentParentId,
    fields: 'id,name,mimeType,size,modifiedTime,webViewLink,thumbnailLink',
  });
  return driveFetch<DriveFileItem>(
    `https://www.googleapis.com/drive/v3/files/${fileId}?${params.toString()}`,
    token,
    { method: 'PATCH' }
  );
}
