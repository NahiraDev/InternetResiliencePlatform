/*
 * Email-link pages (/verify-email, /reset-password).
 * Reads the one-time token from the link the API emailed, then confirms it
 * against the same-origin API. The token is removed from the address bar
 * as soon as it has been read.
 */
(() => {
  'use strict';

  const page = document.body?.dataset.authPage;
  const status = document.querySelector('#status');
  const continueLink = document.querySelector('#continue-link');
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token');
  if (token) window.history.replaceState({}, '', window.location.pathname);

  function setStatus(text, kind) {
    if (!status) return;
    status.textContent = text;
    status.className = `message message-${kind}`;
    status.classList.remove('hidden');
  }

  function showContinue() {
    continueLink?.classList.remove('hidden');
  }

  async function postJson(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      throw new Error(payload.error?.message || `Request failed: ${res.status}`);
    }
    return res.json().catch(() => ({}));
  }

  async function confirmVerification() {
    if (!token) {
      setStatus('This verification link is missing its token. Request a new verification email and try again.', 'error');
      return;
    }
    try {
      await postJson('/api/v1/auth/email-verification/confirm', { token });
      setStatus('Your email address is verified. You can now sign in.', 'success');
      showContinue();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Verification failed. Request a new verification email and try again.', 'error');
    }
  }

  function initReset() {
    const form = document.querySelector('#reset-form');
    const submit = document.querySelector('#reset-submit');
    if (!form) return;
    if (!token) {
      setStatus('This password-reset link is missing its token. Request a new password reset and try again.', 'error');
      if (submit) submit.disabled = true;
      return;
    }
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const password = document.querySelector('#password')?.value ?? '';
      const confirmation = document.querySelector('#confirm-password')?.value ?? '';
      if (password !== confirmation) {
        setStatus('The passwords do not match.', 'error');
        return;
      }
      if (submit) submit.disabled = true;
      try {
        await postJson('/api/v1/auth/password-reset/confirm', { token, password });
        setStatus('Your password has been reset. You can now sign in with the new password.', 'success');
        showContinue();
        form.reset();
      } catch (error) {
        setStatus(error instanceof Error ? error.message : 'Password reset failed. Request a new password reset and try again.', 'error');
        if (submit) submit.disabled = false;
      }
    });
  }

  if (page === 'verify-email') void confirmVerification();
  else if (page === 'reset-password') initReset();
})();
