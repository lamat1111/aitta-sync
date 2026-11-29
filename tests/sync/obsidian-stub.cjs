// Minimal stand-in for the obsidian module, which only exists inside the app.
class TFile { constructor(path) { this.path = path; } }
class TFolder { constructor(path) { this.path = path; } }
class Notice { constructor() {} }
class Modal { constructor(app) { this.app = app; } open() {} close() {} }
class Plugin {}
class PluginSettingTab {}
class SuggestModal extends Modal {}

/**
 * requestUrl modelled on Obsidian's: resolves with { status, headers,
 * arrayBuffer, text, json } and, unless `throw: false`, rejects on 400+.
 * Tests can replace the transport via `stub.transport` to inspect requests.
 */
const stub = {
  Notice,
  TFile,
  TFolder,
  Modal,
  Plugin,
  PluginSettingTab,
  SuggestModal,
  addIcon() {},
  apiVersion: '1.7.3',
  Platform: { isDesktop: true, isMobile: false, isDesktopApp: true, isMobileApp: false, isIosApp: false, isAndroidApp: false, isPhone: false, isTablet: false, isMacOS: false, isWin: true },
  transport: null,
  async requestUrl(param) {
    const p = typeof param === 'string' ? { url: param } : param;
    let status, headers, arrayBuffer;
    if (stub.transport) {
      ({ status, headers, arrayBuffer } = await stub.transport(p));
    } else {
      const res = await fetch(p.url, { method: p.method || 'GET', headers: p.headers, body: p.body });
      arrayBuffer = await res.arrayBuffer();
      status = res.status;
      headers = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
    }
    if (p.throw !== false && status >= 400) {
      throw Object.assign(new Error(`Request failed, status ${status}`), { status });
    }
    return {
      status,
      headers,
      arrayBuffer,
      get text() { return new TextDecoder().decode(arrayBuffer); },
      get json() { return JSON.parse(new TextDecoder().decode(arrayBuffer)); },
    };
  },
};

module.exports = stub;
