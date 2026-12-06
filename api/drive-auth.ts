import type { IncomingMessage, ServerResponse } from 'node:http';

interface DriveAuthBody {
  action?: 'exchange' | 'refresh' | 'status';
  code?: string;
  refreshToken?: string;
  clientId?: string;
  redirectUri?: string;
}

async function readJsonBody(req: IncomingMessage): Promise<DriveAuthBody> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as DriveAuthBody) : {};
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Content-Type', 'application/json');

  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
  const serverClientId =
    process.env.GOOGLE_CLIENT_ID?.trim() || process.env.VITE_GOOGLE_CLIENT_ID?.trim() || '';
  const serverRefreshToken = process.env.GOOGLE_REFRESH_TOKEN?.trim() || '';

  if (req.method === 'GET') {
    res.statusCode = 200;
    res.end(
      JSON.stringify({
        configured: Boolean(clientSecret),
        hasServerRefreshToken: Boolean(clientSecret && serverRefreshToken),
      })
    );
    return;
  }

  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  try {
    const body = await readJsonBody(req);
    const clientId = body.clientId?.trim() || serverClientId;

    if (!clientSecret) {
      res.statusCode = 200;
      res.end(JSON.stringify({ needsClientSecret: true }));
      return;
    }

    if (body.action === 'exchange') {
      if (!body.code || !clientId) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'Missing authorization code or clientId' }));
        return;
      }

      const params = new URLSearchParams({
        code: body.code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: body.redirectUri || 'postmessage',
        grant_type: 'authorization_code',
      });

      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
      const data = (await r.json()) as {
        access_token?: string;
        expires_in?: number;
        refresh_token?: string;
        error?: string;
        error_description?: string;
      };

      if (!r.ok || !data.access_token) {
        res.statusCode = r.status || 400;
        res.end(
          JSON.stringify({
            error: data.error_description || data.error || 'Failed to exchange Google OAuth code',
          })
        );
        return;
      }

      res.statusCode = 200;
      res.end(
        JSON.stringify({
          accessToken: data.access_token,
          expiresIn: data.expires_in ?? 3600,
          refreshToken: data.refresh_token || '',
        })
      );
      return;
    }

    if (body.action === 'refresh') {
      const refreshToken = body.refreshToken?.trim() || serverRefreshToken;
      if (!refreshToken || !clientId) {
        res.statusCode = 200;
        res.end(JSON.stringify({ needsReauth: true }));
        return;
      }

      const params = new URLSearchParams({
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
      });

      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
      const data = (await r.json()) as {
        access_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      };

      if (!r.ok || !data.access_token) {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            needsReauth: true,
            error: data.error_description || data.error || 'Refresh token expired or revoked',
          })
        );
        return;
      }

      res.statusCode = 200;
      res.end(
        JSON.stringify({
          accessToken: data.access_token,
          expiresIn: data.expires_in ?? 3600,
        })
      );
      return;
    }

    res.statusCode = 400;
    res.end(JSON.stringify({ error: 'Unknown action' }));
  } catch (err) {
    res.statusCode = 500;
    res.end(
      JSON.stringify({
        error: err instanceof Error ? err.message : 'Drive auth server error',
      })
    );
  }
}
