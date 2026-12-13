// Reads and writes the tracker sheet through the Schema, so every column is
// found by its header name and nothing here depends on column order.

const { colLetter } = require('./schema');
const form = require('./form');

const CACHE_MS = 15 * 1000;

const trim = (v) => (v === undefined || v === null ? '' : String(v).trim());
const isTrue = (v) => trim(v).toUpperCase() === 'TRUE';

function makeKey(building, unit) {
  const b = trim(building), u = trim(unit);
  if (!u) return '';
  return b ? `${b}-${u}` : u;
}

function splitTags(s) {
  return trim(s) ? trim(s).split(',').map((x) => x.trim()).filter(Boolean) : [];
}

function fmtDateTime(d, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.month}/${p.day}/${p.year} ${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
}

// How a value goes into a cell: tag lists as "a, b", checkboxes as booleans, text trimmed.
const fmtField = (v) => (Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? v : trim(v));

// "2026-11-18" (from an <input type=date>) -> "11/18/2026" so Sheets parses it as a date.
function fmtDateOnly(s) {
  const m = trim(s).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : trim(s);
}

class Tracker {
  constructor(store, schema) {
    this.store = store;
    this.schema = schema;
    this.config = schema.config;
    this.tz = schema.config.timeZone || 'America/Chicago';
    this._cache = {};
    // Saves run one at a time. Each one finds the next empty row and writes to it, so two
    // canvassers saving in the same second could otherwise land on the same row.
    this._queue = Promise.resolve();
    for (const m of ['logInteraction', 'updateTenant', 'replaceTenant', 'markFollowUpDone', 'saveCanvassers', 'addCanvasser', 'markLinkSent']) {
      const fn = this[m].bind(this);
      this[m] = (...args) => this._serial(() => fn(...args));
    }
  }

  _serial(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  _cached(name, loader) {
    const c = this._cache[name];
    if (c && Date.now() - c.at < CACHE_MS) return c.value;
    const value = loader();
    this._cache[name] = { at: Date.now(), value };
    // A failed load (quota, network) is not kept, so the next request tries again.
    value.catch(() => { if (this._cache[name] && this._cache[name].value === value) delete this._cache[name]; });
    return value;
  }

  // Every data tab in one batchGet: one read against the quota however many tabs a screen needs.
  async _rows(tab) {
    const all = await this._cached('rows', async () => {
      const tabs = ['lists', 'tenants', 'interactions', 'people'];
      const have = [];
      for (const t of tabs) if (await this.schema.tab(t)) have.push(t);
      const got = await this.store.batchGet(have.map((t) => this._range(t, 2)));
      return Object.fromEntries(have.map((t, i) => [t, got[i] || []]));
    });
    return all[tab] || [];
  }
  invalidate() { this._cache = {}; }

  _range(tab, fromRow) {
    const name = this.schema.tabName(tab);
    return `'${name}'!A${fromRow}:${colLetter(Math.max(0, this._width(tab) - 1))}`;
  }
  _width(tab) { return (this.schema._tabs && this.schema._tabs[tab] && this.schema._tabs[tab]._width) || 60; }

  // Turn a raw row into an object keyed by field name. Checkbox fields become booleans,
  // the grievance tag field becomes an array, missing optional columns are left undefined.
  _rowToObject(tab, r, i, cols) {
    const o = { row: i + 2 };
    for (const [field, idx] of Object.entries(cols)) {
      if (field.startsWith('_') || idx === -1) continue;
      const v = r[idx];
      if (this.schema.isCheckbox(tab, field)) o[field] = isTrue(v);
      else if (field === 'grievanceTypes' || field === 'leadership') o[field] = splitTags(v);
      else if (field === 'contacts' || field === 'namedCount') o[field] = Number(trim(v) || 0);
      else o[field] = trim(v).startsWith('=') ? '' : trim(v); // a raw formula means "not computed"; fall back below
    }
    return o;
  }

  async lists() {
    return this._cached('lists', async () => {
      const cols = await this.schema.tab('lists');
      const rows = await this._rows('lists');
      const out = {};
      for (const [field, idx] of Object.entries(cols)) {
        if (field.startsWith('_')) continue;
        out[field] = idx === -1 ? [] : rows.map((r) => trim(r[idx])).filter(Boolean);
      }
      return out;
    });
  }

  // Canvassers with their optional emails, row-aligned (lists() drops blanks per column).
  async canvassers() {
    const cols = await this.schema.tab('lists');
    const rows = await this._rows('lists');
    const out = [];
    rows.forEach((r, i) => {
      const name = trim(r[cols.canvassers]);
      if (!name) return;
      out.push({ row: i + 2, name, email: cols.canvasserEmails >= 0 ? trim(r[cols.canvasserEmails]) : '', linkSent: cols.linkSent >= 0 ? trim(r[cols.linkSent]) : '' });
    });
    return out;
  }

  // Replace the canvasser list (names + emails) from row 2 down. Rows beyond the new list are cleared.
  async saveCanvassers(list) {
    const cols = await this.schema.tab('lists');
    const name = this.schema.tabName('lists');
    const current = await this.canvassers();
    const maxRow = Math.max(current.length ? current[current.length - 1].row : 1, list.length + 1);
    const names = [], emails = [];
    for (let r = 2; r <= maxRow; r++) {
      const item = list[r - 2];
      names.push([item ? trim(item.name) : '']);
      emails.push([item ? trim(item.email) : '']);
    }
    await this.store.updateValues(this.schema.cell(name, cols.canvassers, 2), names);
    if (cols.canvasserEmails >= 0) await this.store.updateValues(this.schema.cell(name, cols.canvasserEmails, 2), emails);
    this.invalidate();
  }

  // Add one canvasser (self-registration). Returns the existing or new entry.
  async addCanvasser(name, email) {
    name = trim(name); email = trim(email);
    if (!name) throw new Error('Name is required');
    const cols = await this.schema.tab('lists');
    const tab = this.schema.tabName('lists');
    // Email is the identity: whoever signs up with a known email is that person, whatever
    // they typed as a name. Without an email (or a match), fall back to the name.
    const all = await this.canvassers();
    const existing = (email && all.find((c) => c.email && c.email.toLowerCase() === email.toLowerCase()))
      || all.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      if (email && !existing.email && cols.canvasserEmails >= 0) await this.store.updateValues(this.schema.cell(tab, cols.canvasserEmails, existing.row), [[email]]);
      this.invalidate();
      return { ...existing, email: existing.email || email, created: false };
    }
    const at = (await this._lastFilledRow('lists', 'canvassers')) + 1;
    await this.store.updateValues(this.schema.cell(tab, cols.canvassers, at), [[name]]);
    if (email && cols.canvasserEmails >= 0) await this.store.updateValues(this.schema.cell(tab, cols.canvasserEmails, at), [[email]]);
    this.invalidate();
    return { row: at, name, email, linkSent: '', created: true };
  }

  async markLinkSent(name) {
    const cols = await this.schema.tab('lists');
    if (cols.linkSent === undefined || cols.linkSent < 0) return;
    const c = (await this.canvassers()).find((x) => x.name === name);
    if (!c) return;
    await this.store.updateValues(this.schema.cell(this.schema.tabName('lists'), cols.linkSent, c.row), [[fmtDateTime(new Date(), this.tz)]]);
    this.invalidate();
  }

  async tenants() {
    return this._cached('tenants', async () => {
      const cols = await this.schema.tab('tenants');
      const rows = await this._rows('tenants');
      const out = [];
      rows.forEach((r, i) => {
        if (!trim(r[cols.unit])) return;
        const o = this._rowToObject('tenants', r, i, cols);
        o.building = o.building || '';
        if (!o.key) o.key = makeKey(o.building, o.unit);
        out.push(o);
      });
      return out;
    });
  }

  async interactions() {
    return this._cached('interactions', async () => {
      const cols = await this.schema.tab('interactions');
      const rows = await this._rows('interactions');
      const out = [];
      rows.forEach((r, i) => {
        if (!trim(r[cols.date]) && !trim(r[cols.unit])) return;
        const o = this._rowToObject('interactions', r, i, cols);
        o.building = o.building || '';
        if (!o.key) o.key = makeKey(o.building, o.unit);
        out.push(o);
      });
      return out;
    });
  }

  // Other people in a unit, from the optional Residents tab.
  async people() {
    return this._cached('people', async () => {
      const cols = await this.schema.tab('people');
      if (!cols) return [];
      const rows = await this._rows('people');
      const out = [];
      rows.forEach((r, i) => {
        if (!trim(r[cols.name])) return;
        const o = this._rowToObject('people', r, i, cols);
        o.building = o.building || '';
        o.key = makeKey(o.building, o.unit);
        if (o.key) out.push(o);
      });
      return out;
    });
  }

  // Add or update people in a unit by name (case-insensitive). Blank fields never erase; consent only turns on.
  async upsertPeople(key, building, unit, list) {
    this.invalidate();
    const nextRow = this._rowCounter();
    const { writes, n } = await this._peopleWrites(key, building, unit, list, nextRow);
    await this.store.batchUpdateValues(writes);
    this.invalidate();
    return n;
  }

  // The writes upsertPeople would make, from the current snapshot, without sending them.
  async _peopleWrites(key, building, unit, list, nextRow) {
    const cols = await this.schema.tab('people');
    if (!cols || !Array.isArray(list)) return { writes: [], n: 0 };
    const name = this.schema.tabName('people');
    const onFile = await this.people();
    // The same name twice in one save is one person.
    const byName = new Map();
    for (const p of list) {
      const who = trim(p.name);
      if (!who) continue;
      const fields = byName.get(who.toLowerCase()) || { name: who };
      if (trim(p.phone)) fields.phone = trim(p.phone);
      if (trim(p.email)) fields.email = trim(p.email);
      if (p.okPhone === true) fields.okPhone = true;
      if (p.okEmail === true) fields.okEmail = true;
      if (trim(p.notes)) fields.notes = trim(p.notes);
      byName.set(who.toLowerCase(), fields);
    }
    const writes = [];
    for (const [lower, { name: who, ...fields }] of byName) {
      const existing = onFile.find((x) => x.key === key && x.name.toLowerCase() === lower);
      if (existing) {
        for (const [f, v] of Object.entries(fields)) if (cols[f] >= 0) writes.push({ range: this.schema.cell(name, cols[f], existing.row), values: [[v]] });
      } else {
        const row = this._buildRow('people', cols, { building, unit, name: who, added: fmtDateTime(new Date(), this.tz), ...fields });
        writes.push({ range: `'${name}'!A${await nextRow('people', 'name')}`, values: [row] });
      }
    }
    return { writes, n: byName.size };
  }

  async tenant(key) {
    const t = (await this.tenants()).find((x) => x.key === key);
    if (!t) return null;
    const history = (await this.interactions()).filter((x) => x.key === key).reverse();
    const people = (await this.people()).filter((x) => x.key === key).map(({ row, name, phone, email, okPhone, okEmail, notes }) => ({ row, name, phone, email, okPhone, okEmail, notes }));
    return { ...t, history, people };
  }

  // The checkbox columns put a value on every row, so "last row" is found from a
  // column that is only filled on real rows.
  async _lastFilledRow(tab, field) {
    const cols = await this.schema.tab(tab);
    const name = this.schema.tabName(tab);
    const L = colLetter(cols[field]);
    const rows = await this.store.getValues(`'${name}'!${L}1:${L}`);
    let last = 1;
    rows.forEach((r, i) => { if (trim(r[0])) last = i + 1; });
    return last;
  }

  // Hands out the next empty row per tab, worked out from the snapshot, so several new rows
  // in one save each get their own row without another read. Saves run one at a time.
  _rowCounter() {
    const next = {};
    return async (tab, field) => {
      const k = `${tab}:${field}`;
      if (!(k in next)) {
        const cols = await this.schema.tab(tab);
        const rows = await this._rows(tab);
        let last = 1;
        rows.forEach((r, i) => { if (trim(r[cols[field]])) last = i + 2; });
        next[k] = last + 1;
      }
      return next[k]++;
    };
  }

  // Build a sheet row from {field: value}. Formula columns and unknown columns get
  // null, which the Sheets API treats as "leave this cell alone".
  _buildRow(tab, cols, values) {
    const width = cols._width;
    const row = new Array(width).fill(null);
    for (const [field, idx] of Object.entries(cols)) {
      if (field.startsWith('_') || idx === -1 || idx >= width) continue;
      if (this.schema.isFormula(tab, field)) continue;
      if (field in values) row[idx] = values[field];
      else if (this.schema.isCheckbox(tab, field)) row[idx] = false;
      else row[idx] = '';
    }
    // Extra questions configured by header text (config.extraFields).
    for (const [header, v] of Object.entries(values._extra || {})) {
      const idx = cols._headers.indexOf(String(header).trim().toLowerCase());
      if (idx !== -1 && idx < width) row[idx] = typeof v === 'boolean' ? v : trim(v);
    }
    return row;
  }

  async logInteraction(input) {
    const building = trim(input.building);
    const unit = trim(input.unit);
    if (!unit) throw new Error('Unit is required');
    if (!trim(input.canvasser)) throw new Error('Canvasser is required');
    const key = makeKey(building, unit);
    const cols = await this.schema.tab('interactions');
    const tcols = await this.schema.tab('tenants');
    const spec = form.availableFields(form.formSpec(this.config), { interactions: cols, tenants: tcols });
    // Older callers pass extra questions as { extra: { header: value } }.
    const values = { ...input };
    for (const [hdr, v] of Object.entries(input.extra || {})) values['h:' + hdr] = v;
    if (!trim(values.type) || !trim(values.response)) throw new Error('Type and response are required');
    const problem = form.validate(spec, values, null);
    if (problem) throw new Error(problem);

    // The conversation row: fixed columns plus every interaction-target question.
    const rowValues = { date: fmtDateTime(new Date(), this.tz), unit, building, canvasser: trim(input.canvasser), done: false, _extra: {} };
    const tenantFields = {}, tenantHeaders = {};
    for (const f of spec) {
      if (!(f.id in values)) continue;
      const raw = values[f.id];
      const v = f.kind === 'checkbox' ? raw === true : f.kind === 'tags' ? (Array.isArray(raw) ? raw.map(trim).filter(Boolean) : splitTags(raw)) : f.kind === 'date' ? fmtDateOnly(raw) : trim(raw);
      const header = form.headerOf(f);
      if (f.target === 'tenant') {
        if (f.kind === 'checkbox' && f.onlyOn && !v) continue; // consent is never withdrawn from the door form
        if (f.kind !== 'checkbox' && f.kind !== 'tags' && !v) continue; // blank never erases what's on file
        if (header !== null) tenantHeaders[header] = v; else tenantFields[f.id] = v;
      } else if (header !== null) rowValues._extra[header] = v;
      else rowValues[f.id] = f.kind === 'tags' ? v.join(', ') : v;
    }
    // Type and response are always written even when a config leaves them out of the form.
    rowValues.type = trim(values.type); rowValues.response = trim(values.response);
    // One fresh read of the sheet decides every row this save touches, and every write goes
    // out in one request: three calls to Google per save (read, write, reload for the reply).
    this.invalidate();
    const nextRow = this._rowCounter();
    const writes = [];
    const at = await nextRow('interactions', 'date');
    writes.push({ range: `'${this.schema.tabName('interactions')}'!A${at}`, values: [this._buildRow('interactions', cols, rowValues)] });

    const t = (await this.tenants()).find((x) => x.key === key);
    const created = !t;
    if (created) {
      const ns = this.config.newUnitStatus || {};
      const response = trim(values.response);
      const status = (ns.whenResponseIs && ns.whenResponseIs[response]) || ns.otherwise || 'Contacted';
      const fields = {};
      for (const [k, v] of Object.entries(tenantFields)) if (!this.schema.isFormula('tenants', k)) fields[k] = fmtField(v);
      const extra = {};
      for (const [h, v] of Object.entries(tenantHeaders)) extra[h] = fmtField(v);
      const row = this._buildRow('tenants', tcols, { building, unit, name: trim(values.who), status, ...fields, _extra: extra });
      writes.push({ range: `'${this.schema.tabName('tenants')}'!A${await nextRow('tenants', 'unit')}`, values: [row] });
    } else {
      // Tags replace the set only when they differ.
      const changed = {};
      for (const [k, v] of Object.entries(tenantFields)) {
        if (Array.isArray(v) && v.join(', ') === (t[k] || []).join(', ')) continue;
        changed[k] = v;
      }
      writes.push(...this._fieldWrites(tcols, t.row, changed, tenantHeaders));
    }

    if (Array.isArray(input.people)) writes.push(...(await this._peopleWrites(key, building, unit, input.people, nextRow)).writes);

    const lcols = await this.schema.tab('lists');
    if (building && lcols.buildings >= 0 && !((await this.lists()).buildings || []).includes(building)) {
      writes.push({ range: this.schema.cell(this.schema.tabName('lists'), lcols.buildings, await nextRow('lists', 'buildings')), values: [[building]] });
    }

    await this.store.batchUpdateValues(writes);
    this.invalidate();
    // Needs the rows just written, so it reads again: only when the main contact changes.
    if (trim(input.makePrimary)) await this.makePrimary(key, trim(input.makePrimary));
    return { key, created, interactionRow: at };
  }

  async _writeFields(row, fields, headers = {}) {
    await this.store.batchUpdateValues(this._fieldWrites(await this.schema.tab('tenants'), row, fields, headers));
  }

  // Cell writes for tenant fields (by field id) and extra questions (by header text).
  _fieldWrites(cols, row, fields, headers = {}) {
    const name = this.schema.tabName('tenants');
    const writes = [];
    for (const [field, v] of Object.entries(fields)) {
      const idx = cols[field];
      if (idx === undefined || idx === -1 || this.schema.isFormula('tenants', field)) continue;
      writes.push({ range: this.schema.cell(name, idx, row), values: [[fmtField(v)]] });
    }
    for (const [header, v] of Object.entries(headers)) {
      const idx = cols._headers.indexOf(String(header).trim().toLowerCase());
      if (idx === -1) continue;
      writes.push({ range: this.schema.cell(name, idx, row), values: [[fmtField(v)]] });
    }
    return writes;
  }

  // Fields organizers may edit from the tenant screen, per config.editableFields.
  async updateTenant(key, fields) {
    const t = (await this.tenants()).find((x) => x.key === key);
    if (!t) throw new Error('No tenant with key ' + key);
    const allowed = new Set(this.config.editableFields || []);
    const picked = {};
    for (const [k, v] of Object.entries(fields)) if (allowed.has(k)) picked[k] = v;
    await this._writeFields(t.row, picked);
    this.invalidate();
    return this.tenant(key);
  }

  // Make one of the unit's other residents the main contact: their name, phone, email and
  // consents trade places with the current tenant's, who becomes a resident on the same row.
  async makePrimary(key, personName) {
    const t = (await this.tenants()).find((x) => x.key === key);
    const pcols = await this.schema.tab('people');
    if (!t || !pcols) return false;
    const who = trim(personName);
    const p = (await this.people()).find((x) => x.key === key && x.name.toLowerCase() === who.toLowerCase());
    if (!p || !t.name) return false;
    const pname = this.schema.tabName('people');
    const tcols = await this.schema.tab('tenants');
    const swap = ['name', 'phone', 'email', 'okPhone', 'okEmail'];
    const toTenant = {}, toPerson = {};
    for (const f of swap) {
      toTenant[f] = p[f] === undefined ? '' : p[f];
      toPerson[f] = t[f] === undefined ? '' : t[f];
    }
    // Everything else that is about the person (config.personFields) has no column on the
    // Residents tab, so it is cleared from the row and kept, in words, on the demoted person's note.
    const others = (this.config.personFields || []).filter((f) => !swap.includes(f) && tcols[f] >= 0 && !this.schema.isFormula('tenants', f));
    const kept = [];
    for (const f of others) {
      const v = t[f];
      const header = this.config.columns.tenants[f] || f;
      if (v === true) kept.push(header.replace(/\?$/, ''));
      else if (typeof v === 'string' && v) kept.push(`${header.replace(/\?$/, '')}: ${v}`);
      toTenant[f] = this.schema.isCheckbox('tenants', f) ? false : '';
    }
    const stamp = fmtDateTime(new Date(), this.tz).slice(0, 10);
    if (tcols.notes >= 0) toTenant.notes = `Main contact changed from ${t.name} to ${p.name} on ${stamp}.` + (t.notes ? `\n${t.notes}` : '');
    await this._writeFields(t.row, toTenant);
    const writes = [];
    for (const [f, v] of Object.entries(toPerson)) if (pcols[f] >= 0) writes.push({ range: this.schema.cell(pname, pcols[f], p.row), values: [[v]] });
    if (pcols.notes >= 0) {
      const note = [kept.length ? `On file while main contact (until ${stamp}): ${kept.join('; ')}` : '', p.notes ? `Previous note on ${p.name}: ${p.notes}` : ''].filter(Boolean).join('\n');
      writes.push({ range: this.schema.cell(pname, pcols.notes, p.row), values: [[note]] });
    }
    await this.store.batchUpdateValues(writes);
    this.invalidate();
    return true;
  }

  // A new household in the unit. Person-level fields are cleared (config.personFields), a note
  // records who was there before, the unit's grievances and conversation history stay.
  async replaceTenant(key, newName) {
    const t = (await this.tenants()).find((x) => x.key === key);
    if (!t) throw new Error('No tenant with that unit');
    const cols = await this.schema.tab('tenants');
    const person = (this.config.personFields || ['name', 'phone', 'email', 'okPhone', 'okEmail']).filter((f) => cols[f] >= 0 && !this.schema.isFormula('tenants', f));
    const fields = {};
    for (const f of person) fields[f] = this.schema.isCheckbox('tenants', f) ? false : '';
    fields.name = trim(newName);
    const ns = this.config.newUnitStatus || {};
    if (cols.status >= 0) fields.status = ns.otherwise || 'Contacted';
    if (cols.notes >= 0) {
      const was = [t.name || 'unnamed tenant', t.phone, t.email].filter(Boolean).join(', ');
      const extra = t.accessibility && person.includes('accessibility') ? ` Visit notes then: ${t.accessibility}.` : '';
      fields.notes = `Previous tenant: ${was}; replaced ${fmtDateTime(new Date(), this.tz).slice(0, 10)}; full record on the Former tenants tab.${extra}` + (t.notes ? `\n${t.notes}` : '');
    }
    // Keep the whole old record: copy the tenant's row, and their household members, to the
    // Former tenants tab before the unit row is cleared for the new person.
    const pcols = await this.schema.tab('people');
    const gone = pcols ? (await this.people()).filter((p) => p.key === key) : [];
    await this._archiveFormer(t, gone, trim(newName));
    await this._writeFields(t.row, fields);
    // The old household's other residents leave the Household members tab.
    if (pcols) {
      const name = this.schema.tabName('people');
      await this.store.batchUpdateValues(gone.map((p) => ({ range: `'${name}'!A${p.row}`, values: [this._buildRow('people', pcols, {}).map((v) => (v === false ? false : v === null ? null : ''))] })));
    }
    this.invalidate();
    return this.tenant(key);
  }

  // Former tenants tab: same headers as the tenants tab, plus when, by whom, and in what role.
  // Created the first time it's needed.
  async _archiveFormer(t, household, newName) {
    const title = (this.config.tabs && this.config.tabs.former) || 'Former tenants';
    const tname = this.schema.tabName('tenants');
    const headers = ((await this.store.getValues(`'${tname}'!1:1`))[0] || []).map((h) => String(h || ''));
    const extra = ['Was', 'Left (replaced on)', 'Replaced by'];
    const titles = ((await this.store.meta()).sheets || []).map((x) => x.properties.title);
    if (!titles.includes(title)) {
      await this.store.batchUpdate([{ addSheet: { properties: { title, gridProperties: { rowCount: 500, columnCount: headers.length + extra.length, frozenRowCount: 1 } } } }]);
      await this.store.updateValues(`'${title}'!A1`, [[...headers, ...extra]]);
    }
    const fheaders = ((await this.store.getValues(`'${title}'!1:1`))[0] || []).map((h) => String(h || '').trim().toLowerCase());
    const stamp = fmtDateTime(new Date(), this.tz).slice(0, 10);
    const raw = (await this.store.getValues(`'${tname}'!A${t.row}:${colLetter(headers.length - 1)}${t.row}`))[0] || [];
    const byHeader = (pairs) => fheaders.map((h) => (h in pairs ? pairs[h] : ''));
    const rows = [];
    const main = {};
    headers.forEach((h, i) => { main[h.trim().toLowerCase()] = raw[i] === undefined ? '' : raw[i]; });
    Object.assign(main, { was: 'Main contact', 'left (replaced on)': stamp, 'replaced by': newName });
    rows.push(byHeader(main));
    const pname = this.schema.tabName('people');
    const pheaders = household.length ? ((await this.store.getValues(`'${pname}'!1:1`))[0] || []).map((h) => String(h || '').trim().toLowerCase()) : [];
    for (const p of household) {
      const praw = (await this.store.getValues(`'${pname}'!A${p.row}:${colLetter(pheaders.length - 1)}${p.row}`))[0] || [];
      const m = {};
      pheaders.forEach((h, i) => { m[h] = praw[i] === undefined ? '' : praw[i]; });
      Object.assign(m, { was: 'Household member', 'left (replaced on)': stamp, 'replaced by': newName });
      rows.push(byHeader(m));
    }
    // First empty row after anything with content in any column we wrote.
    const all = await this.store.getValues(`'${title}'!A2:${colLetter(fheaders.length - 1)}`);
    let at = 2; all.forEach((r, i) => { if ((r || []).some((v) => String(v ?? '').trim() && v !== 'FALSE')) at = i + 3; });
    await this.store.updateValues(`'${title}'!A${at}`, rows);
  }

  async markFollowUpDone(row) {
    const cols = await this.schema.tab('interactions');
    if (cols.done === -1) throw new Error('This sheet has no follow-up done column');
    await this.store.updateValues(this.schema.cell(this.schema.tabName('interactions'), cols.done, row), [[true]]);
    this.invalidate();
  }
}

module.exports = { Tracker, makeKey, splitTags, fmtDateTime, fmtDateOnly };
