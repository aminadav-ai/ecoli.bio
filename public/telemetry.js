// First-party, privacy-respecting site telemetry for ecoli.bio.
// Zero tracking cookies, zero third-party requests.

const OWNER_IGNORE_KEY = 'ecoli_owner_ignore';
const SESSION_REF_KEY = 'ecoli_entry_referrer_v1';

const BOT_UA_RE =
  /HeadlessChrome|PhantomJS|Playwright|Puppeteer|Selenium|webdriver|bot\b|crawler|spider|slurp|curl\/|wget\/|python-requests|Lighthouse|PageSpeed/i;

let visitSent = false;
const sentActions = new Set();

function isIgnoredClient() {
  try {
    if (typeof navigator === 'undefined') return true;
    if (navigator.webdriver) return true;
    if (BOT_UA_RE.test(navigator.userAgent || '')) return true;
    if (navigator.doNotTrack === '1' || window.doNotTrack === '1' || navigator.globalPrivacyControl === true) {
      return true;
    }
    if (localStorage.getItem(OWNER_IGNORE_KEY) === '1') return true;
  } catch {
    // ignore storage access issues
  }
  return false;
}

export function getSessionEntryReferrer() {
  try {
    const cached = sessionStorage.getItem(SESSION_REF_KEY);
    if (cached) return cached;

    const params = new URLSearchParams(window.location.search);
    const utm = params.get('utm_source') || params.get('ref') || params.get('from');
    let ref = '';
    if (utm && utm.trim()) {
      ref = utm.trim().slice(0, 120);
    } else if (document.referrer) {
      try {
        const u = new URL(document.referrer);
        if (u.hostname && u.hostname !== window.location.hostname && !u.hostname.endsWith('.ecoli.bio')) {
          ref = document.referrer.slice(0, 300);
        }
      } catch {
        ref = '';
      }
    }
    const finalRef = ref || 'direct';
    sessionStorage.setItem(SESSION_REF_KEY, finalRef);
    return finalRef;
  } catch {
    return 'direct';
  }
}

function getBrowserLang() {
  try {
    const raw = (Array.isArray(navigator.languages) && navigator.languages[0]) || navigator.language || 'en';
    return String(raw).slice(0, 24);
  } catch {
    return 'en';
  }
}

function postJson(endpoint, payload, useBeacon = false) {
  const body = JSON.stringify(payload);
  if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([body], { type: 'application/json' });
      if (navigator.sendBeacon(endpoint, blob)) return;
    } catch {
      // fall through
    }
  }
  try {
    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
      credentials: 'same-origin',
    }).catch(() => {});
  } catch {
    // never disrupt app UX
  }
}

export function trackVisit() {
  if (visitSent || isIgnoredClient()) return;
  visitSent = true;
  postJson('/api/visit', {
    browserLang: getBrowserLang(),
    referrer: getSessionEntryReferrer(),
  });
}

export function trackAction(action, { beacon = false } = {}) {
  if (!action || typeof action !== 'string') return;
  if (isIgnoredClient()) return;
  if (sentActions.has(action)) return;
  sentActions.add(action);
  postJson(
    '/api/log-action',
    {
      action,
      browserLang: getBrowserLang(),
      referrer: getSessionEntryReferrer(),
    },
    beacon,
  );
}

// Auto-initialize on ecoli.bio main app (skip /report)
if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/report')) {
  window.__ecoliTrackAction = trackAction;
  trackVisit();

  window.addEventListener('DOMContentLoaded', () => {
    const searchInput = document.getElementById('map-search-input');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        if ((searchInput.value || '').trim().length >= 2) trackAction('search_map');
      });
    }
    document.addEventListener('click', (e) => {
      const a = e.target && e.target.closest ? e.target.closest('a[href*="github.com"]') : null;
      if (a) trackAction('click_github', { beacon: true });
      const scen = e.target && e.target.closest ? e.target.closest('[data-scenario], .scenario-btn, .preset-btn') : null;
      if (scen) trackAction('select_scenario');
    });
  });
}
