// Resolves the config's header names to column positions by reading each tab's
// header row. Nothing else in the app knows a column letter.

const fs = require('fs');
const path = require('path');

const REQUIRED = {
  tenants: ['unit', 'name', 'status'],
  interactions: ['date', 'unit', 'canvasser', 'type', 'response'],
  lists: ['canvassers', 'types', 'responses', 'statuses'],
  people: ['unit', 'name'],
};
// Tabs the sheet may not have. Their fields resolve to null and the feature is simply off.
const OPTIONAL_TABS = ['people'];
const HEADER_CACHE_MS = 5 * 60 * 1000;

function loadConfig(configPath) {
  const p = configPath || process.env.CONFIG_PATH || path.join(__dirname, '..', 'config', 'default.json');
  const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  cfg._path = p;
  return cfg;
}

const norm = (s) => String(s || '').trim().toLowerCase();

function colLetter(i) {
  let s = ''; i += 1;
  while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
  return s;
}

class Schema {
  constructor(store, config) {
    this.store = store;
    this.config = config;
    this._tabs = null;
    this._at = 0;
  }

  tabName(tab) { return this.config.tabs[tab]; }

  // Returns { field -> 0-based column index } for a tab, -1 for missing optional fields.
  // Every request in flight shares one header lookup, so a burst of canvassers opening
  // the app when the cache expires costs two reads, not two per tab per person.
  async tab(tab) {
    if (!this._tabs || Date.now() - this._at > HEADER_CACHE_MS) {
      if (!this._loading) this._loading = this._resolveAll().finally(() => { this._loading = null; });
      await this._loading;
    }
    return this._tabs[tab];
  }

  async _resolveAll() {
    const tabs = {};
    const all = ['tenants', 'interactions', 'lists', ...OPTIONAL_TABS];
    const wantOptional = OPTIONAL_TABS.filter((tab) => this.tabName(tab) && this.config.columns[tab]);
    const titles = wantOptional.length ? ((await this.store.meta()).sheets || []).map((x) => x.properties.title) : [];
    const present = all.filter((tab) => !OPTIONAL_TABS.includes(tab) || (wantOptional.includes(tab) && titles.includes(this.tabName(tab))));
    const headerRows = await this.store.batchGet(present.map((tab) => `'${this.tabName(tab)}'!1:1`));
    for (const tab of all) {
      const name = this.tabName(tab);
      const at = present.indexOf(tab);
      if (at === -1) { tabs[tab] = null; continue; }
      const headers = ((headerRows[at] || [])[0] || []).map(norm);
      const wanted = this.config.columns[tab];
      const idx = {};
      const missing = [];
      for (const [field, header] of Object.entries(wanted)) {
        const i = headers.indexOf(norm(header));
        idx[field] = i;
        if (i === -1 && REQUIRED[tab].includes(field)) missing.push(`${field} (header "${header}")`);
      }
      if (missing.length && OPTIONAL_TABS.includes(tab)) { tabs[tab] = null; continue; }
      if (missing.length) {
        throw new Error(`Tab "${name}" is missing required columns: ${missing.join(', ')}. ` +
          `Rename the headers in the sheet or change config.columns.${tab} in ${this.config._path}.`);
      }
      idx._headers = headers;
      idx._width = headers.length;
      tabs[tab] = idx;
    }
    this._tabs = tabs;
    this._at = Date.now();
  }

  // Which tenant fields this sheet actually has (over the full set the app knows), for the UI.
  async features() {
    const t = await this.tab('tenants');
    const known = Object.keys(loadConfig().columns.tenants);
    const out = {};
    for (const f of known) out[f] = t[f] !== undefined && t[f] !== -1;
    out.people = !!(await this.tab('people'));
    return out;
  }

  isCheckbox(tab, field) { return (this.config.checkboxFields[tab] || []).includes(field); }
  isFormula(tab, field) { return (this.config.formulaFields[tab] || []).includes(field); }

  // A1 range for one cell.
  cell(tabName, colIndex, row) { return `'${tabName}'!${colLetter(colIndex)}${row}`; }
}

module.exports = { Schema, loadConfig, colLetter, REQUIRED, OPTIONAL_TABS };
