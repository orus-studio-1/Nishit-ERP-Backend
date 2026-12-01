import crypto from 'crypto';
import { ImapFlow, type FetchMessageObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import prisma from '../../lib/prisma';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const GMAIL_SCOPE = 'https://mail.google.com/';

function oauthConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
  const apiRoot = (process.env.API_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}/api/v1`).replace(/\/$/, '');
  const redirectUri = process.env.GOOGLE_REDIRECT_URI || `${apiRoot}/mail/google/callback`;
  if (!clientId || !clientSecret) throw new Error('Google Mail OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
  return { clientId, clientSecret, frontendUrl, redirectUri };
}

function encryptionKey() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error('Mail token encryption is unavailable');
  return crypto.createHash('sha256').update(process.env.JWT_SECRET).digest();
}

function encryptSecret(value: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptSecret(value: string) {
  const [version, iv, tag, encrypted] = value.split('.');
  if (version !== 'v1' || !iv || !tag || !encrypted) throw new Error('Stored Gmail credentials are invalid');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}

async function googleRequest(url: string, init?: RequestInit): Promise<Record<string, any>> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = typeof (body as any)?.error_description === 'string' ? (body as any).error_description : 'Google rejected the request';
    throw new Error(detail);
  }
  return body;
}

export async function beginGoogleConnect(userId: string, companyId: string) {
  const config = oauthConfig();
  await prisma.mailOAuthState.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  const state = crypto.randomBytes(32).toString('base64url');
  await prisma.mailOAuthState.create({ data: { state, userId, companyId, expiresAt: new Date(Date.now() + 10 * 60_000) } });
  const url = new URL(GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: `openid email ${GMAIL_SCOPE}`,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  }).toString();
  return { authorizationUrl: url.toString() };
}

export async function finishGoogleConnect(code: string, rawState: string) {
  const state = await prisma.mailOAuthState.findUnique({ where: { state: rawState } });
  if (!state || state.expiresAt < new Date()) {
    if (state) await prisma.mailOAuthState.delete({ where: { state: rawState } });
    throw new Error('Google connection request expired. Start the connection again.');
  }
  await prisma.mailOAuthState.delete({ where: { state: rawState } });

  const config = oauthConfig();
  const token = await googleRequest(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!token.access_token) throw new Error('Google did not return an access token');
  const profile = await googleRequest(GOOGLE_USERINFO_URL, { headers: { Authorization: `Bearer ${token.access_token}` } });
  const email = String(profile.email || '').trim().toLowerCase();
  if (!email || profile.email_verified === false) throw new Error('Google did not provide a verified email address');

  const existing = await prisma.mailAccount.findUnique({ where: { userId_email: { userId: state.userId, email } } });
  const refreshToken = token.refresh_token || (existing?.refreshTokenEncrypted ? decryptSecret(existing.refreshTokenEncrypted) : null);
  if (!refreshToken) throw new Error('Google did not provide a refresh token. Remove ERP access from your Google Account and reconnect.');
  await prisma.mailAccount.upsert({
    where: { userId_email: { userId: state.userId, email } },
    update: { companyId: state.companyId, refreshTokenEncrypted: encryptSecret(refreshToken), status: 'ACTIVE' },
    create: { companyId: state.companyId, userId: state.userId, email, refreshTokenEncrypted: encryptSecret(refreshToken) },
  });
  return { email, frontendUrl: config.frontendUrl };
}

export async function getFrontendUrl() {
  return oauthConfig().frontendUrl;
}

export async function listConnectedAccounts(userId: string, companyId: string) {
  return prisma.mailAccount.findMany({
    where: { userId, companyId, status: 'ACTIVE' },
    select: { id: true, email: true, status: true, lastSyncedAt: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });
}

export async function getOwnedAccount(accountId: string, userId: string, companyId: string) {
  const account = await prisma.mailAccount.findFirst({ where: { id: accountId, userId, companyId, status: 'ACTIVE' } });
  if (!account) throw new Error('Connected Gmail account not found');
  return account;
}

export async function disconnectAccount(accountId: string, userId: string, companyId: string) {
  const result = await prisma.mailAccount.updateMany({
    where: { id: accountId, userId, companyId },
    data: { status: 'REVOKED', refreshTokenEncrypted: '' },
  });
  if (!result.count) throw new Error('Connected Gmail account not found');
}

async function createImapClient(account: { email: string; refreshTokenEncrypted: string }) {
  const { clientId, clientSecret } = oauthConfig();
  const refreshToken = decryptSecret(account.refreshTokenEncrypted);
  const token = await googleRequest(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
  });
  if (!token.access_token) throw new Error('Google mailbox authorization expired. Reconnect the account.');
  return new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    logger: false,
    auth: { user: account.email, accessToken: token.access_token },
  });
}

async function withImap<T>(account: { email: string; refreshTokenEncrypted: string }, work: (client: ImapFlow) => Promise<T>) {
  const client = await createImapClient(account);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

function addressList(addresses?: Array<{ name?: string; address?: string }> | null) {
  return (addresses || []).filter(item => item.address).map(item => ({ name: item.name || '', address: item.address! }));
}

async function parseImapMessage(message: FetchMessageObject) {
  const parsed = message.source ? await simpleParser(message.source) : null;
  const textBody = parsed?.text || '';
  return {
    uid: message.uid,
    threadId: message.threadId || `message-${message.uid}`,
    subject: parsed?.subject || message.envelope?.subject || '(No subject)',
    from: parsed?.from?.value?.map(item => ({ name: item.name || '', address: item.address || '' })) || addressList(message.envelope?.from),
    to: parsed?.to && !Array.isArray(parsed.to) ? parsed.to.value.map(item => ({ name: item.name || '', address: item.address || '' })) : addressList(message.envelope?.to),
    date: new Date(parsed?.date || message.internalDate || message.envelope?.date || new Date()).toISOString(),
    snippet: textBody.replace(/\s+/g, ' ').trim().slice(0, 240),
    text: textBody.slice(0, 100_000),
    messageId: parsed?.messageId || message.envelope?.messageId || '',
    inReplyTo: parsed?.inReplyTo || message.envelope?.inReplyTo || '',
    references: parsed?.references || [],
    unread: !message.flags?.has('\\Seen'),
  };
}

export async function listFolders(account: { email: string; refreshTokenEncrypted: string }) {
  return withImap(account, async client => {
    const folders = await client.list();
    return folders.map(folder => ({ path: folder.path, name: folder.name, specialUse: folder.specialUse || null }));
  });
}

export async function listThreads(account: { email: string; refreshTokenEncrypted: string }, folderPath: string, requestedLimit: number) {
  const limit = Math.min(Math.max(requestedLimit || 25, 1), 50);
  return withImap(account, async client => {
    const lock = await client.getMailboxLock(folderPath);
    try {
      const exists = client.mailbox ? client.mailbox.exists : 0;
      if (!exists) return [];
      const start = Math.max(1, exists - 99);
      const messages = await client.fetchAll(`${start}:*`, { uid: true, threadId: true, envelope: true, flags: true, internalDate: true, source: { maxLength: 24_000 } });
      const groups = new Map<string, Awaited<ReturnType<typeof parseImapMessage>>[]>();
      for (const message of messages) {
        const parsed = await parseImapMessage(message);
        const group = groups.get(parsed.threadId) || [];
        group.push(parsed);
        groups.set(parsed.threadId, group);
      }
      return Array.from(groups.entries()).map(([threadId, items]) => {
        items.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
        const latest = items[items.length - 1];
        return {
          threadId,
          subject: latest.subject,
          from: latest.from,
          date: latest.date,
          snippet: latest.snippet,
          messageCount: items.length,
          unread: items.some(item => item.unread),
          latestUid: latest.uid,
        };
      }).sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, limit);
    } finally {
      lock.release();
    }
  });
}

export async function getThread(account: { email: string; refreshTokenEncrypted: string }, folderPath: string, threadId: string) {
  return withImap(account, async client => {
    const lock = await client.getMailboxLock(folderPath);
    try {
      const found = await client.search({ threadId }, { uid: true });
      if (!found || found.length === 0) return [];
      const messages = await client.fetchAll(found, { uid: true, threadId: true, envelope: true, flags: true, internalDate: true, source: { maxLength: 250_000 } }, { uid: true });
      if (found.length) await client.messageFlagsAdd(found, ['\\Seen'], { uid: true });
      const parsed = await Promise.all(messages.map(parseImapMessage));
      return parsed.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    } finally {
      lock.release();
    }
  });
}

type MailAttachmentInput = { filename: string; contentType?: string; contentBase64: string };
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHMENT_COUNT = 5;

function normalizeMailAttachments(value: unknown) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENT_COUNT) throw new Error(`Attach up to ${MAX_ATTACHMENT_COUNT} files`);
  return (value as MailAttachmentInput[]).map(file => {
    if (!file || typeof file.filename !== 'string' || !file.filename.trim() || typeof file.contentBase64 !== 'string') throw new Error('Invalid attachment');
    const encoded = file.contentBase64.replace(/^data:[^;]+;base64,/, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) throw new Error(`Invalid attachment data for ${file.filename}`);
    const content = Buffer.from(encoded, 'base64');
    if (content.length > MAX_ATTACHMENT_BYTES) throw new Error(`${file.filename} exceeds the 4 MB attachment limit`);
    return { filename: file.filename.trim().slice(0, 255), contentType: file.contentType || 'application/octet-stream', content };
  });
}

export async function replyToThread(account: { email: string; refreshTokenEncrypted: string }, folderPath: string, threadId: string, text: string, attachmentInput?: unknown) {
  const body = String(text || '').trim();
  if (!body) throw new Error('Reply message cannot be empty');

  const threadMessages = await getThread(account, folderPath, threadId);
  if (!threadMessages.length) throw new Error('Email thread not found');
  const inbound = threadMessages.filter(message => message.from.every(sender => sender.address.toLowerCase() !== account.email.toLowerCase()));
  const candidates = inbound.length ? inbound : threadMessages;
  const target = candidates[candidates.length - 1];
  const recipient = target.from[0]?.address;
  if (!recipient) throw new Error('The latest email does not have a reply address');

  const { clientId, clientSecret } = oauthConfig();
  const refreshToken = decryptSecret(account.refreshTokenEncrypted);
  const token = await googleRequest(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
  });
  const transport = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { type: 'OAuth2', user: account.email, clientId, clientSecret, refreshToken, accessToken: token.access_token },
  });
  const subject = target.subject.toLowerCase().startsWith('re:') ? target.subject : `Re: ${target.subject}`;
  const references = Array.from(new Set(threadMessages.map(message => message.messageId).filter(Boolean))).slice(-20);
  return transport.sendMail({
    from: account.email,
    to: recipient,
    subject,
    text: body,
    inReplyTo: target.messageId || undefined,
    references: references.length ? references : undefined,
    attachments: normalizeMailAttachments(attachmentInput),
  });
}

export async function sendNewMail(account: { email: string; refreshTokenEncrypted: string }, to: string, subject: string, text: string, attachmentInput?: unknown) {
  const recipient = String(to || '').trim();
  const title = String(subject || '').trim();
  const body = String(text || '').trim();
  if (!recipient || recipient.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) throw new Error('Enter a valid recipient email address');
  if (!title || title.length > 998) throw new Error('Subject is required and must be 998 characters or fewer');
  if (!body || body.length > 20_000) throw new Error('Message is required and must be 20,000 characters or fewer');

  const { clientId, clientSecret } = oauthConfig();
  const refreshToken = decryptSecret(account.refreshTokenEncrypted);
  const token = await googleRequest(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
  });
  const transport = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { type: 'OAuth2', user: account.email, clientId, clientSecret, refreshToken, accessToken: token.access_token },
  });
  return transport.sendMail({ from: account.email, to: recipient, subject: title, text: body, attachments: normalizeMailAttachments(attachmentInput) });
}
