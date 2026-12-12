import { authorizationCodeRequest, getOAuth2Tokens } from 'better-auth/oauth2';

export function githubRequests({ fetchImpl = fetch, timeout = 8000, onVerifiedEmails = () => {} } = {}) {
  async function json(url, options, signal) {
    const response = await fetchImpl(url, { ...options, signal, redirect: 'error' });
    if (!response.ok) throw Error('GitHub unavailable');
    return response.json();
  }
  return {
    id: 'cal-github-deadlines',
    init(context) {
      const provider = context.socialProviders.find(provider => provider.id === 'github');
      // The built-in provider has no upstream deadline, including response-body reads.
      provider.validateAuthorizationCode = async ({ code, codeVerifier, redirectURI, signal: externalSignal }) => {
        const signal = externalSignal ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
        try {
          const request = await authorizationCodeRequest({ code, codeVerifier, redirectURI, options: provider.options });
          const data = await json('https://github.com/login/oauth/access_token', { method: 'POST', ...request }, signal);
          if (data.error || typeof data.access_token !== 'string' || !data.access_token) return null;
          return getOAuth2Tokens(data);
        } catch { return null; }
      };
      provider.getUserInfo = async (token, { signal: externalSignal } = {}) => {
        const signal = externalSignal ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
        try {
          const options = { headers: { 'User-Agent': 'calendar-account', Authorization: `Bearer ${token.accessToken}` } };
          const profile = await json('https://api.github.com/user', options, signal);
          const emails = await json('https://api.github.com/user/emails', options, signal);
          if (!Number.isSafeInteger(profile.id) || profile.id <= 0 || !Array.isArray(emails)) return null;
          if (!profile.email) profile.email = (emails.find(email => email.primary) ?? emails[0])?.email;
          if (typeof profile.email !== 'string' || !profile.email) return null;
          const verifiedEmails = emails.filter(email => email.verified === true && typeof email.email === 'string').map(email => email.email.trim().toLowerCase());
          onVerifiedEmails(verifiedEmails);
          return {
            user: { name: profile.name || profile.login || '', email: profile.email, image: profile.avatar_url, emailVerified: emails.find(email => email.email === profile.email)?.verified === true },
            data: { ...profile, verifiedEmails },
          };
        } catch { return null; }
      };
    },
  };
}
