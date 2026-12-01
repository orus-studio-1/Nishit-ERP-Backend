import { Router } from 'express';
import {
  connectGoogle,
  getMailFolders,
  getMailThread,
  getMailThreads,
  googleCallback,
  listMailAccounts,
  removeMailAccount,
  sendMailReply,
  sendNewMailMessage,
} from '../controllers/mail.controller';
import { authenticate } from '../middleware/auth';

const router = Router();

// OAuth redirects back from Google without the ERP bearer token; the single-use state
// stored during connect binds the callback to the initiating user and company.
router.get('/google/callback', googleCallback);
router.use(authenticate);
router.get('/accounts', listMailAccounts);
router.post('/google/connect', connectGoogle);
router.post('/accounts/:accountId/send', sendNewMailMessage);
router.delete('/accounts/:accountId', removeMailAccount);
router.get('/accounts/:accountId/folders', getMailFolders);
router.get('/accounts/:accountId/threads', getMailThreads);
router.get('/accounts/:accountId/threads/:threadId', getMailThread);
router.post('/accounts/:accountId/threads/:threadId/reply', sendMailReply);

export default router;
