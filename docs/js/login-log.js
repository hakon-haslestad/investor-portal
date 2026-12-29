// Tells the Apps Script web app that this member just signed in, so it can
// stamp LastLogin in the Members tab. The browser cannot write it itself:
// members hold a read-only Sheets token. The time is set by the script, not
// here, so a wrong clock on a phone does not matter.
//
// Best effort by design: nothing here may delay or break entering the portal.

(function () {
  async function record() {
    try {
      // One stamp per completed sign-in. A reload or a write-scope upgrade
      // leaves nothing to take.
      if (!window.Auth.takeFreshSignIn()) return false;
      const url = (window.PORTAL_CONFIG && window.PORTAL_CONFIG.ROOMS_URL) || '';
      if (!url) return false;
      const token = await window.Auth.accessToken();
      // text/plain keeps the request "simple": Apps Script does not answer a
      // CORS preflight (see games/room.js).
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'login', token }),
        redirect: 'follow',
        keepalive: true,
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'refused');
      return true;
    } catch (e) {
      console.warn('[login-log] last login was not recorded:', (e && e.message) || e);
      return false;
    }
  }

  window.LoginLog = { record };
})();
