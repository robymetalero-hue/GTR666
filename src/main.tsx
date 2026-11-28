// Polyfill CustomEvent for older browsers / webviews (e.g. WeChat, WebView, old Safari) where new CustomEvent() throws "Illegal constructor"
try {
  if (typeof window !== 'undefined') {
    new window.CustomEvent('test-custom-event');
  }
} catch (e) {
  const CustomEventPolyfill = function (event: string, params?: any) {
    params = params || { bubbles: false, cancelable: false, detail: null };
    const evt = document.createEvent('CustomEvent');
    evt.initCustomEvent(event, params.bubbles, params.cancelable, params.detail);
    return evt;
  };
  CustomEventPolyfill.prototype = window.Event.prototype;
  (window as any).CustomEvent = CustomEventPolyfill;
}

// Force Bolivia Time (America/La_Paz, UTC-4) and es-BO locale globally on Date prototype methods
const originalToLocaleString = Date.prototype.toLocaleString;
Date.prototype.toLocaleString = function (
  this: Date,
  locales?: Intl.LocalesArgument,
  options?: Intl.DateTimeFormatOptions
): string {
  return originalToLocaleString.call(this, locales || 'es-BO', {
    timeZone: 'America/La_Paz',
    ...options
  });
};

const originalToLocaleDateString = Date.prototype.toLocaleDateString;
Date.prototype.toLocaleDateString = function (
  this: Date,
  locales?: Intl.LocalesArgument,
  options?: Intl.DateTimeFormatOptions
): string {
  return originalToLocaleDateString.call(this, locales || 'es-BO', {
    timeZone: 'America/La_Paz',
    ...options
  });
};

const originalToLocaleTimeString = Date.prototype.toLocaleTimeString;
Date.prototype.toLocaleTimeString = function (
  this: Date,
  locales?: Intl.LocalesArgument,
  options?: Intl.DateTimeFormatOptions
): string {
  return originalToLocaleTimeString.call(this, locales || 'es-BO', {
    timeZone: 'America/La_Paz',
    ...options
  });
};

const originalToISOString = Date.prototype.toISOString;
Date.prototype.toISOString = function () {
  const time = this.getTime();
  if (isNaN(time)) {
    return originalToISOString.call(this);
  }
  // Subtract 4 hours to get Bolivia time (UTC-4) and format as UTC ISO string
  const boliviaTime = new Date(time - (4 * 60 * 60 * 1000));
  return originalToISOString.call(boliviaTime);
};

let cachedUserStr: string | null = null;
let cachedUserObj: any = null;

const originalFetch = typeof window !== 'undefined' && window.fetch ? window.fetch.bind(window) : fetch;
const patchedFetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let url = '';
  if (typeof input === 'string') {
    url = input;
  } else if (input instanceof URL) {
    url = input.href;
  } else if (input && typeof input === 'object' && 'url' in input) {
    url = (input as any).url;
  }
  if (!url.startsWith('http') || url.startsWith(window.location.origin)) {
    init = init || {};
    const headersObj: Record<string, string> = {};
    if (init.headers) {
      if (typeof (init.headers as any).forEach === 'function') {
        (init.headers as any).forEach((value: string, key: string) => {
          headersObj[key.toLowerCase()] = value;
        });
      } else if (Array.isArray(init.headers)) {
        init.headers.forEach(([key, value]) => {
          headersObj[key.toLowerCase()] = value;
        });
      } else if (typeof init.headers === 'object') {
        Object.keys(init.headers).forEach(key => {
          headersObj[key.toLowerCase()] = (init.headers as any)[key];
        });
      }
    }

    // Attach explicit environment header: default to production unless sandbox mode is explicitly enabled
    if (!headersObj['x-app-environment']) {
      const isSandbox = localStorage.getItem('gtr_sandbox_mode') === 'true';
      headersObj['x-app-environment'] = isSandbox ? 'sandbox' : 'production';
    }

    // Attach Authorization token if available
    const token = localStorage.getItem('auth_token');
    if (token && token.trim() && (!headersObj['authorization'] || headersObj['authorization'] === 'Bearer ' || headersObj['authorization'] === 'Bearer undefined')) {
      headersObj['authorization'] = `Bearer ${token.trim()}`;
    } else if (!token && (headersObj['authorization'] === 'Bearer ' || headersObj['authorization'] === 'Bearer undefined')) {
      delete headersObj['authorization'];
    }

    // Attach user identification headers if available
    const userJson = localStorage.getItem('user');
    if (userJson) {
      try {
        if (userJson !== cachedUserStr) {
            cachedUserStr = userJson;
            cachedUserObj = JSON.parse(userJson);
        }
        const user = cachedUserObj;
        if (user) {
          if (!headersObj['x-user-id'] && user.id) {
            headersObj['x-user-id'] = String(user.id);
          }
          if (!headersObj['x-user-role'] && user.role) {
            headersObj['x-user-role'] = String(user.role);
          }
          if (!headersObj['x-user-username'] && user.username) {
            headersObj['x-user-username'] = String(user.username);
          }
          if (!headersObj['x-user-name'] && user.username) {
            headersObj['x-user-name'] = String(user.username);
          }
          if (!headersObj['x-user-permissions'] && user.permissions) {
            headersObj['x-user-permissions'] = JSON.stringify(user.permissions);
          }
        }
      } catch (err) {
        console.error("Error parsing user in fetch patch", err);
      }
    }

    // Attach short-lived in-memory supervisor unlock token (never persisted to localStorage)
    const supervisorToken = typeof window !== 'undefined' ? (window as any).__gtrSupervisorToken : null;
    if (supervisorToken && !headersObj['x-supervisor-token']) {
      headersObj['x-supervisor-token'] = String(supervisorToken);
    }

    // Propagate strict Kiosk Lock state to server so Kiosk terminals can never alter inventory stock or approve counts
    if (!headersObj['x-kiosk-locked'] && !url.includes('/api/auth/verify-supervisor')) {
      const runtimeKioskLocked = typeof window !== 'undefined' && (window as any).__gtrIsKioskLocked !== undefined
        ? Boolean((window as any).__gtrIsKioskLocked)
        : (localStorage.getItem('kioskMode') === 'true' && !(typeof window !== 'undefined' && (window as any).__gtrSupervisorUnlocked === true));
      if (runtimeKioskLocked) {
        headersObj['x-kiosk-locked'] = 'true';
      }
    }

    init.headers = headersObj;
  }
  return originalFetch(input, init).then(res => {
    if (res.status === 401 && !url.includes('/auth/login')) {
        console.warn("[Fetch Interceptor] Received 401 Unauthorized for URL:", url);
    }
    return res;
  });
};

try {
  Object.defineProperty(window, 'fetch', {
    value: patchedFetch,
    writable: true,
    configurable: true,
    enumerable: true
  });
} catch {
  try {
    (window as any).fetch = patchedFetch;
  } catch {
    try {
      Object.defineProperty(Window.prototype, 'fetch', {
        value: patchedFetch,
        writable: true,
        configurable: true,
        enumerable: true
      });
    } catch (err) {
      console.warn("[Fetch Interceptor] Could not patch fetch globally:", err);
    }
  }
}

import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

window.addEventListener('unhandledrejection', async (event) => {
  if (event.reason && event.reason.message && event.reason.message.includes('Failed to fetch dynamically imported module')) {
    event.preventDefault();
    console.warn("Chunk load error detected. Clearing stale caches and updating Service Worker...");
    try {
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        for (const registration of registrations) {
          registration.active?.postMessage({ type: 'CLEAR_CACHES' });
          registration.waiting?.postMessage({ type: 'SKIP_WAITING' });
          await registration.update().catch(() => {});
        }
      }
      if (window.caches) {
        const keys = await window.caches.keys();
        for (const key of keys) {
          await window.caches.delete(key);
        }
      }
      window.location.reload();
    } catch (e) {
      window.location.reload();
    }
  }
});

// Service Worker Registration for PWA Standalone, Offline Execution & Native Web Push
if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
  window.addEventListener('load', () => {
    // Clean up any legacy Workbox registerSW registrations that are not /sw.js
    navigator.serviceWorker.getRegistrations().then((regs) => {
      for (const r of regs) {
        const scriptUrl = r.active?.scriptURL || r.installing?.scriptURL || r.waiting?.scriptURL || '';
        if (scriptUrl && !scriptUrl.endsWith('/sw.js')) {
          r.unregister().catch(() => {});
        }
      }
    }).catch(() => {});

    // updateViaCache: 'none' forces browser to always query server directly for sw.js changes
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        (window as any).__pwaServiceWorkerReg = reg;
        console.log('[PWA] Service Worker registrado exitosamente con scope:', reg.scope);
        
        // Immediate check on load to detect newly deployed code
        reg.update().catch(() => {});

        // Periodic background update check every 2.5 minutes when online
        setInterval(() => {
          if (navigator.onLine) {
            reg.update().catch(() => {});
          }
        }, 150000);

        // If there is already a waiting worker on load
        if (reg.waiting && navigator.serviceWorker.controller) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          window.dispatchEvent(new CustomEvent('pwa-update-available', { detail: { registration: reg } }));
        }

        // Check for updates on install
        reg.addEventListener('updatefound', () => {
          const installingWorker = reg.installing;
          if (installingWorker) {
            installingWorker.addEventListener('statechange', () => {
              if (installingWorker.state === 'installed' && navigator.serviceWorker.controller) {
                console.log('[PWA] Nueva versión detectada y lista para aplicar.');
                installingWorker.postMessage({ type: 'SKIP_WAITING' });
                window.dispatchEvent(new CustomEvent('pwa-update-available', { detail: { registration: reg } }));
              }
            });
          }
        });
      })
      .catch((err) => {
        console.warn('[PWA] Error al registrar Service Worker:', err);
      });
  });

  // Forward Service Worker push navigation and display messages to the app window
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'NAVIGATE_FROM_PUSH') {
      window.dispatchEvent(new CustomEvent('gtr-navigate-from-push', { detail: data }));
    } else if (data.type === 'PUSH_NOTIFICATION_DISPLAYED') {
      (window as any).__lastDisplayedPushTag = data.tag;
      window.dispatchEvent(new CustomEvent('gtr-push-displayed', { detail: data }));
    }
  });

  // When new Service Worker activates and takes control:
  let hasTriggeredAutoRefresh = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hasTriggeredAutoRefresh || (window as any).__pwaIsHandlingRefresh) return;
    hasTriggeredAutoRefresh = true;
    console.log('[PWA] Nueva versión activada. Recargando terminal de forma inmediata y limpia...');
    
    // Prevent duplicate rapid reload if App.tsx already triggered one
    try {
      const lastReload = localStorage.getItem('last_auto_version_reload');
      const now = Date.now();
      if (lastReload && (now - parseInt(lastReload, 10)) < 45000) {
        console.log('[PWA] Recarga reciente detectada, posponiendo reload automático para evitar bucle.');
        return;
      }
      localStorage.setItem('last_auto_version_reload', String(now));
    } catch {}
    
    window.location.reload();
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
