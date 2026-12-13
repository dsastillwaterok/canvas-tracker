// Thin wrapper over the Google Sheets API. Everything the app reads or writes
// goes through getValues / updateValues so the rest of the code never touches
// googleapis directly, and tests can swap in the in-memory MockStore below.

const { google } = require('googleapis');

// Accepts the key file as JSON, as base64 of the JSON, with or without surrounding
// quotes, and with the private key's newlines either escaped or literal. Hosting
// dashboards mangle this value in all of those ways.
function parseCredentials(json) {
  let raw = String(json || '').trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) raw = raw.slice(1, -1).trim();
  const attempts = [];
  const tryParse = (text, how) => {
    try { const o = JSON.parse(text); if (o && o.client_email && o.private_key) return o; attempts.push(how + ': parsed but not a service account key'); }
    catch (e) { attempts.push(how + ': ' + e.message.split('\n')[0]); }
    return null;
  };
  const brace = raw.indexOf('{');
  if (brace !== -1) {
    const text = raw.slice(brace, raw.lastIndexOf('}') + 1);
    const o = tryParse(text, 'as JSON') || tryParse(text.replace(/\r?\n/g, '\\n'), 'as JSON with literal newlines');
    if (o) return o;
  }
  const b64 = raw.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=_-]+$/.test(b64)) {
    const decoded = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const o = tryParse(decoded, 'as base64');
    if (o) return o;
  }
  throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not a service account key. Paste the whole contents of the downloaded JSON file, or base64 of it, with no quotes around it. Tried: ' + attempts.join('; '));
}

class SheetStore {
  constructor({ sheetId, credentialsJson }) {
    if (!sheetId) throw new Error('SHEET_ID is not set');
    if (!credentialsJson) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not set');
    const creds = parseCredentials(credentialsJson);
    const auth = new google.auth.GoogleAuth({
      credentials: creds,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    this.sheetId = sheetId;
    this.api = google.sheets({ version: 'v4', auth });
  }

  // Raw batchUpdate (tabs, formatting, validation). Used by the setup script.
  async batchUpdate(requests) {
    const res = await this.api.spreadsheets.batchUpdate({ spreadsheetId: this.sheetId, requestBody: { requests } });
    return res.data;
  }

  async meta() {
    const res = await this.api.spreadsheets.get({ spreadsheetId: this.sheetId, fields: 'properties.title,sheets.properties' });
    return res.data;
  }

  // Returns a 2D array of displayed values (dates come back formatted as shown in the sheet).
  async getValues(range) {
    const res = await this.api.spreadsheets.values.get({
      spreadsheetId: this.sheetId,
      range,
      valueRenderOption: 'FORMATTED_VALUE',
    });
    return res.data.values || [];
  }

  // Several ranges in one request. The API counts it as one read against the quota
  // (60 a minute for the whole app, since every canvasser shares the service account).
  async batchGet(ranges) {
    if (!ranges.length) return [];
    const res = await this.api.spreadsheets.values.batchGet({
      spreadsheetId: this.sheetId,
      ranges,
      valueRenderOption: 'FORMATTED_VALUE',
    });
    return (res.data.valueRanges || []).map((v) => v.values || []);
  }

  // Several writes in one request: [{ range, values }]. One write against the quota.
  async batchUpdateValues(data) {
    if (!data.length) return;
    await this.api.spreadsheets.values.batchUpdate({
      spreadsheetId: this.sheetId,
      requestBody: { valueInputOption: 'USER_ENTERED', data },
    });
  }

  // Writes a 2D array starting at the top-left of `range`. USER_ENTERED so dates
  // and TRUE/FALSE are parsed the way typing them would be.
  async updateValues(range, values) {
    await this.api.spreadsheets.values.update({
      spreadsheetId: this.sheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values },
    });
  }
}

// In-memory stand-in with the same interface, for local development and tests.
// Seeded with a small slice of realistic data so the UI has something to show.
class MockStore {
  constructor(seed) {
    this.tabs = seed;
  }
  _parse(range) {
    const col = (s) => s.split('').reduce((n, c) => n * 26 + (c.charCodeAt(0) - 64), 0) - 1;
    // Row-only ranges like 'Tab'!1:1
    const rm = range.match(/^'?([^'!]+)'?!(\d+):(\d+)$/);
    if (rm) return { tab: rm[1], r0: parseInt(rm[2], 10) - 1, c0: 0, r1: parseInt(rm[3], 10) - 1, c1: Infinity };
    const m = range.match(/^'?([^'!]+)'?!([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/);
    if (!m) throw new Error('MockStore cannot parse range ' + range);
    return {
      tab: m[1],
      r0: m[3] ? parseInt(m[3], 10) - 1 : 0,
      c0: col(m[2]),
      r1: m[5] ? parseInt(m[5], 10) - 1 : Infinity,
      c1: m[4] ? col(m[4]) : (m[3] && !m[4] ? col(m[2]) : col(m[2])),
    };
  }
  async getValues(range) {
    const { tab, r0, c0, r1, c1 } = this._parse(range);
    if (!(tab in this.tabs)) throw new Error(`Unable to parse range: ${range}`);
    const rows = this.tabs[tab];
    const out = [];
    for (let r = r0; r <= Math.min(r1, rows.length - 1); r++) {
      const row = rows[r] || [];
      out.push(row.slice(c0, c1 === Infinity ? undefined : c1 + 1).map((v) => (v === undefined || v === null ? '' : String(v))));
    }
    while (out.length && out[out.length - 1].every((v) => v === '')) out.pop();
    return out;
  }
  async batchGet(ranges) {
    return Promise.all(ranges.map((r) => this.getValues(r)));
  }
  async batchUpdateValues(data) {
    for (const d of data) await this.updateValues(d.range, d.values);
  }
  async meta() {
    return { properties: { title: 'Mock sheet' }, sheets: Object.keys(this.tabs).map((title, i) => ({ properties: { title, sheetId: i, hidden: this.hidden && this.hidden.has(title) } })) };
  }
  // Only what setup needs: add / delete tabs. Formatting and validation are accepted and ignored.
  async batchUpdate(requests) {
    this.hidden = this.hidden || new Set();
    for (const r of requests) {
      if (r.addSheet) { const t = r.addSheet.properties.title; if (this.tabs[t]) throw new Error(`A sheet with the name "${t}" already exists.`); this.tabs[t] = []; if (r.addSheet.properties.hidden) this.hidden.add(t); }
      if (r.deleteSheet) { const t = Object.keys(this.tabs)[r.deleteSheet.sheetId]; delete this.tabs[t]; }
    }
    return {};
  }
  async updateValues(range, values) {
    const { tab, r0, c0 } = this._parse(range);
    if (!(tab in this.tabs)) throw new Error(`Unable to parse range: ${range}`);
    const rows = this.tabs[tab];
    values.forEach((vals, i) => {
      const row = (rows[r0 + i] = rows[r0 + i] || []);
      vals.forEach((v, j) => { if (v !== null && v !== undefined) row[c0 + j] = v; }); // null = leave the cell alone, like the real API
    });
  }
}

module.exports = { SheetStore, MockStore };
