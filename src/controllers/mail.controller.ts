import { Request, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { error, success } from '../utils/response';
import {
  beginGoogleConnect,
  disconnectAccount,
  finishGoogleConnect,
  getFrontendUrl,
  getOwnedAccount,
  getThread,
  listConnectedAccounts,
  listFolders,
  listThreads,
  replyToThread,
  sendNewMail,
} from '../services/mail/gmail.service';

const actor = (req: AuthRequest) => {
  if (!req.user?.id || !req.user.companyId) throw new Error('Authenticated company context is required');
  return { userId: req.user.id, companyId: req.user.companyId };
};

function handleError(res: Response, err: unknown) {
  const failure = err as (Error & { responseStatus?: string; responseText?: string }) | undefined;
  const rawMessage = failure instanceof Error ? failure.message : 'Unable to complete Gmail request';
  // ImapFlow intentionally uses the generic "Command failed" text for tagged NO/BAD
  // responses. Include Gmail's server response so mailbox setup/auth errors are actionable.
  const message = failure?.responseText
    ? `Gmail IMAP rejected the ${failure.responseStatus || 'mailbox'} command: ${failure.responseText}`
    : rawMessage;
  // Gmail's IMAP authentication is separate from the ERP session. Never return 401
  // for provider credentials: the frontend correctly interprets API 401 as ERP logout.
  const isProviderAuthFailure = failure?.responseStatus === 'NO' && /AUTHENTICATIONFAILED|Invalid credentials|AUTHENTICATE/i.test(failure.responseText || '');
  if (isProviderAuthFailure) {
    return error(
      res,
      'Gmail rejected the mailbox OAuth token. In Google Cloud, allow the https://mail.google.com/ scope and add this account as a test user if the app is in Testing. Then disconnect here, remove the app from Google Account > Security > Third-party connections, reconnect, and grant access again.',
      502,
    );
  }
  const status = message.includes('not found') ? 404 : message.includes('not configured') || message.includes('unavailable') ? 503 : 400;
  return error(res, message, status);
}

export const listMailAccounts = async (req: AuthRequest, res: Response) => {
  try { return success(res, await listConnectedAccounts(actor(req).userId, actor(req).companyId)); }
  catch (err) { return handleError(res, err); }
};

export const connectGoogle = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, companyId } = actor(req);
    return success(res, await beginGoogleConnect(userId, companyId));
  } catch (err) { return handleError(res, err); }
};

export const googleCallback = async (req: Request, res: Response) => {
  let frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
  try {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) throw new Error('Google connection was cancelled or did not return a valid code');
    const result = await finishGoogleConnect(code, state);
    frontendUrl = result.frontendUrl;
    const destination = new URL('/mails', `${frontendUrl}/`);
    destination.searchParams.set('connected', '1');
    destination.searchParams.set('email', result.email);
    return res.redirect(destination.toString());
  } catch (err) {
    try { frontendUrl = await getFrontendUrl(); } catch { /* OAuth settings may not be configured yet. */ }
    const destination = new URL('/mails', `${frontendUrl}/`);
    const googleError = typeof req.query.error === 'string' ? req.query.error : '';
    destination.searchParams.set('oauthError', googleError === 'access_denied' ? 'access_denied' : err instanceof Error && err.message.includes('not configured') ? 'setup_required' : 'connection_failed');
    return res.redirect(destination.toString());
  }
};

export const removeMailAccount = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, companyId } = actor(req);
    await disconnectAccount(req.params.accountId, userId, companyId);
    return success(res, null, 'Gmail account disconnected');
  } catch (err) { return handleError(res, err); }
};

export const getMailFolders = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, companyId } = actor(req);
    const account = await getOwnedAccount(req.params.accountId, userId, companyId);
    return success(res, await listFolders(account));
  } catch (err) { return handleError(res, err); }
};

export const getMailThreads = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, companyId } = actor(req);
    const account = await getOwnedAccount(req.params.accountId, userId, companyId);
    const folder = typeof req.query.folder === 'string' ? req.query.folder : 'INBOX';
    const limit = Number(req.query.limit) || 25;
    return success(res, await listThreads(account, folder, limit));
  } catch (err) { return handleError(res, err); }
};

export const getMailThread = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, companyId } = actor(req);
    const account = await getOwnedAccount(req.params.accountId, userId, companyId);
    const folder = typeof req.query.folder === 'string' ? req.query.folder : 'INBOX';
    return success(res, await getThread(account, folder, req.params.threadId));
  } catch (err) { return handleError(res, err); }
};

export const sendMailReply = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, companyId } = actor(req);
    const account = await getOwnedAccount(req.params.accountId, userId, companyId);
    const folder = typeof req.body?.folder === 'string' ? req.body.folder : 'INBOX';
    const result = await replyToThread(account, folder, req.params.threadId, req.body?.text, req.body?.attachments);
    return success(res, { messageId: result.messageId }, 'Reply sent');
  } catch (err) { return handleError(res, err); }
};

export const sendNewMailMessage = async (req: AuthRequest, res: Response) => {
  try {
    const { userId, companyId } = actor(req);
    const account = await getOwnedAccount(req.params.accountId, userId, companyId);
    const result = await sendNewMail(account, req.body?.to, req.body?.subject, req.body?.text, req.body?.attachments);
    return success(res, { messageId: result.messageId }, 'Email sent');
  } catch (err) { return handleError(res, err); }
};
