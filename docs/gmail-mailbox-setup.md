# Gmail mailbox setup

The Mails page uses Google OAuth (IMAP XOAUTH2 for reading and SMTP OAuth2 for replies). No Google password or access token is stored in the browser.

## Google Cloud

1. Create or select a Google Cloud project and configure its OAuth consent screen. The Gmail API does not need to be enabled for this IMAP/SMTP implementation.
2. Add `https://mail.google.com/` under **Data Access**. IMAP and SMTP require this full-mail restricted scope; Google recommends Gmail API scopes for apps that do not need IMAP/SMTP.
3. While the OAuth app is in Testing, add each tester's Google account to the test users list.
4. Create an OAuth Client ID of type **Web application**.
5. Add the backend callback URL below to **Authorized redirect URIs**. It must exactly match `GOOGLE_REDIRECT_URI`.
6. After changing scopes, disconnect the account in Mails, remove the app's grant from Google Account > Security > Third-party connections, then connect again and approve the requested access.

The `https://mail.google.com/` scope is restricted and grants broad mailbox access. Google may require OAuth verification before allowing general production users.

## Backend environment

Set these variables in the backend environment (never put the client secret in frontend variables):

```env
GOOGLE_CLIENT_ID=your-google-oauth-client-id
GOOGLE_CLIENT_SECRET=your-google-oauth-client-secret
GOOGLE_REDIRECT_URI=http://localhost:5000/api/v1/mail/google/callback
FRONTEND_URL=http://localhost:3000
```

`GOOGLE_REDIRECT_URI` may be omitted for local development; it defaults to the callback above. If the backend is hosted elsewhere, set it to the public HTTPS callback and register that exact value in Google Cloud. `JWT_SECRET` must be configured (the server already requires at least 32 characters); it is used to encrypt stored refresh tokens.

After applying the Prisma migration, restart the backend and frontend, open **Mails**, and choose **Connect Google account**. The API endpoints are mounted under `/api/v1/mail`.
