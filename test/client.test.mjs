/**
 * Pure-Node tests for the Client half of @local/session-delete.
 *
 * Run: node test/client.test.mjs
 * No browser, no real DSH, no network, no third-party packages.
 * React/ReactDOM are replaced with a tiny createElement mock; components that
 * use hooks are exercised through pure view models + registration assertions,
 * while hook-free presentational atoms (Modal chrome, buttons, toast, icons)
 * are rendered as plain virtual trees and inspected directly.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('ok - ' + name);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.error('FAIL - ' + name);
    console.error(error && error.stack ? error.stack : error);
  }
}

/* ------------------------------------------------------------------ *
 * Load the module through a fake window.__ModuleLoader__
 * ------------------------------------------------------------------ */

let definition = null;
new Function('window', source)({
  __ModuleLoader__: {
    load(def) { definition = def; },
  },
});

assert.ok(definition, 'window.__ModuleLoader__.load must be called');
assert.equal(definition.id, '@local/session-delete');

// Hooks delegate to the tiny renderer installed further below; outside a render they fail loudly.
let activeRuntime = null;
function makeReactMock() {
  const Fragment = Symbol('Fragment');
  function createElement(type, props, ...children) {
    const flat = [];
    const visit = (items) => {
      for (const item of items) {
        if (Array.isArray(item)) visit(item);
        else if (item !== null && item !== undefined && item !== false && item !== true) flat.push(item);
      }
    };
    visit(children);
    return { type, props: props || {}, children: flat };
  }
  const hook = (name, ...args) => {
    if (!activeRuntime) throw new Error('hook ' + name + ' used outside a render');
    return activeRuntime[name](...args);
  };
  return {
    Fragment,
    createElement,
    forwardRef: render => render,
    useState: (...args) => hook('state', ...args),
    useEffect: (...args) => hook('effect', ...args),
    useLayoutEffect: (...args) => hook('effect', ...args),
    useRef: (...args) => hook('ref', ...args),
  };
}

const reactMock = makeReactMock();
const reactDomMock = {
  createPortal(node, container) {
    return { __portal: true, node, container };
  },
};
const requiredNames = [];
const mod = definition.factory((name) => {
  requiredNames.push(name);
  if (name === 'react') return reactMock;
  if (name === 'react-dom') return reactDomMock;
  if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return {
    Tooltip({ label, children }) {
      return reactMock.createElement('span', { 'data-tooltip': label }, children);
    },
  };
  throw new Error('unexpected require: ' + name);
});
const hook = globalThis.__dshSessionDeleteTest;

assert.deepEqual(requiredNames, ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives/client']);
assert.ok(hook, 'test hook must be exposed after factory()');

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function interpolate(template, params) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    params && params[key] !== undefined && params[key] !== null ? String(params[key]) : match
  ));
}

function makeT(dict) {
  return (key, params) => interpolate(dict[key] !== undefined ? dict[key] : key, params);
}

const tZh = makeT(hook.ZH);
const tEn = makeT(hook.EN);

function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (typeof node === 'string') { visit(node); return; }
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
  if (typeof node !== 'object') return;
  // Resolve function components with the mock's element tree (icons etc.); they use no hooks.
  if (typeof node.type === 'function') { walk(node.type(node.props), visit); return; }
  visit(node);
  if (Array.isArray(node.children)) for (const child of node.children) walk(child, visit);
}

function findAll(node, predicate) {
  const hits = [];
  walk(node, (item) => { if (predicate(item)) hits.push(item); });
  return hits;
}

function findOne(node, predicate) {
  const hits = findAll(node, predicate);
  assert.equal(hits.length, 1, 'expected exactly one matching node');
  return hits[0];
}

function textOf(node) {
  const parts = [];
  walk(node, (item) => { if (typeof item === 'string') parts.push(item); });
  return parts.join('');
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

function makeResponse(options = {}) {
  const status = options.status === undefined ? 200 : options.status;
  const contentType = options.contentType || 'application/json';
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 403 ? 'Forbidden' : (status === 500 ? 'Internal Server Error' : 'OK'),
    headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? contentType : null; } },
    json: async () => {
      if (options.body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return options.body;
    },
    text: async () => (options.text !== undefined ? options.text : JSON.stringify(options.body)),
  };
}

function makeStreamResponse(options = {}) {
  const status = options.status === undefined ? 200 : options.status;
  const contentType = options.contentType || 'application/x-ndjson';
  const encoder = new TextEncoder();
  const parts = options.chunks || (options.text !== undefined ? [options.text] : []);
  let index = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? contentType : null; } },
    json: async () => { throw new SyntaxError('not json'); },
    text: async () => parts.join(''),
    body: {
      getReader() {
        return {
          read: async () => {
            if (options.failAfter !== undefined && index >= options.failAfter) throw new Error('socket closed');
            if (index >= parts.length) return { done: true, value: undefined };
            const value = typeof parts[index] === 'string' ? encoder.encode(parts[index]) : parts[index];
            index += 1;
            return { done: false, value };
          },
        };
      },
    },
  };
}

function captureFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = {
      url,
      init,
      body: init && typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

function translate(dict) {
  return makeT(dict);
}

/* ------------------------------------------------------------------ *
 * Fake DSH client context
 * ------------------------------------------------------------------ */

function createFakeCtx(options = {}) {
  const state = {
    lang: options.lang || 'zh',
    permissionAllowed: options.permissionAllowed !== false,
    currentSessions: new Set(options.currentSessions || []),
    byId: options.byId || { s1: { displayTitle: '会话一' }, s2: { displayTitle: '会话二' } },
    menus: [],
    menuDisposers: [],
    registrations: [],
    slotInjections: [],
    slotDisposers: [],
    localeRegistrations: [],
    localeDisposed: false,
    effects: [],
    cleanups: [],
    selectedPanels: [],
    startSessionCalls: 0,
    refreshCalls: 0,
    permissionCalls: [],
    remoteAccessPresent: options.remoteAccessPresent !== false,
    startSessionThrows: options.startSessionThrows === true,
    startSessionRejects: options.startSessionRejects === true,
    refreshFails: options.refreshFails === true,
  };
  const doc = options.document || {
    baseURI: 'http://127.0.0.1:18014/',
    activeElement: options.activeElement || null,
    body: { tagName: 'BODY' },
    head: {
      children: [],
      appendChild(el) { this.children.push(el); el.parentNode = this; return el; },
      removeChild(el) { const i = this.children.indexOf(el); if (i >= 0) this.children.splice(i, 1); el.parentNode = null; return el; },
    },
    createElement(tag) {
      const el = {
        tagName: String(tag).toUpperCase(),
        attributes: {},
        textContent: '',
        parentNode: null,
        setAttribute(key, value) { this.attributes[key] = String(value); },
        remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      };
      return el;
    },
    querySelector() { return null; },
    addEventListener() {},
    removeEventListener() {},
  };
  const translateNow = (key, params) => interpolate(
    (state.lang === 'zh' ? hook.ZH : hook.EN)[key] !== undefined
      ? (state.lang === 'zh' ? hook.ZH : hook.EN)[key] : ('[' + key + ']'),
    params,
  );
  const locale = {
    getSnapshot() { return state.lang; },
    subscribe() { return () => {}; },
    register(ns, dictionaries) {
      state.localeRegistrations.push({ ns, dictionaries });
      if (dictionaries && dictionaries[state.lang]) {
        // keep runtime translation in sync with what the plugin registered
      }
      return () => { state.localeDisposed = true; };
    },
    bind(ns) {
      state.boundNamespace = ns;
      return (key, params) => translateNow(key, params);
    },
  };
  const permissionSource = (kind, id, action) => {
    state.permissionCalls.push({ kind, id, action });
    return { getSnapshot: () => state.permissionAllowed, subscribe: () => () => {} };
  };
  const ctx = {
    effect(fn, label) {
      state.effects.push(label);
      const cleanup = fn();
      const disposer = typeof cleanup === 'function' ? cleanup : () => {};
      state.cleanups.push({ label, disposer });
      return () => { disposer(); };
    },
    get(name) {
      if (name === 'remoteAccess') return state.remoteAccessPresent ? { source: permissionSource } : undefined;
      return undefined;
    },
    slots: {
      inject(name, callback) {
        state.slotInjections.push(name);
        const result = callback();
        const disposers = [];
        if (result && typeof result[Symbol.iterator] === 'function') {
          for (const item of result) if (typeof item === 'function') disposers.push(item);
        } else if (typeof result === 'function') {
          disposers.push(result);
        }
        const dispose = () => { for (const d of disposers.slice().reverse()) d(); };
        state.slotDisposers.push({ name, dispose });
        return dispose;
      },
      register(options, component) {
        const reg = { options, component, disposed: false };
        state.registrations.push(reg);
        return () => { reg.disposed = true; };
      },
    },
    contextMenus: {
      register(contribution) {
        state.menus.push(contribution);
        const dispose = () => { contribution.__disposed = true; };
        state.menuDisposers.push(dispose);
        return dispose;
      },
    },
    sessions: {
      list: { getSnapshot: () => ({ byId: state.byId }), subscribe: () => () => {} },
      retainInfo: (id) => ({
        getSnapshot: () => ({ retainedBy: state.currentSessions.has(id) ? { mainView: 1 } : {} }),
        subscribe: () => () => {},
      }),
      refresh: async () => {
        state.refreshCalls += 1;
        if (state.refreshFails) throw new Error('refresh failed');
      },
    },
    layout: { selectPanel: (id) => { state.selectedPanels.push(id); } },
    uiWorkspace: {
      startSession: () => {
        state.startSessionCalls += 1;
        if (state.startSessionThrows) throw new Error('start failed');
        if (state.startSessionRejects) return Promise.reject(new Error('start rejected'));
        return undefined;
      },
    },
    locale,
  };
  return { ctx, state, doc };
}

function setupClient(options = {}) {
  const fake = createFakeCtx(options);
  const previousDocument = globalThis.document;
  globalThis.document = fake.doc;
  hook.instance = undefined;
  mod.apply(fake.ctx);
  const instance = hook.instance;
  assert.ok(instance, 'apply() must publish the test seam');
  return {
    ...fake,
    instance,
    cleanup() {
      for (const item of fake.state.cleanups.slice().reverse()) {
        try { item.disposer(); } catch (error) { /* cleanup is best effort in tests */ }
      }
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
    },
  };
}

function getRegistration(state, name) {
  const hits = state.registrations.filter((reg) => reg.options && reg.options.name === name);
  assert.equal(hits.length, 1, 'expected exactly one registration for slot ' + name);
  return hits[0];
}

function getMenu(state, id) {
  const hits = state.menus.filter((menu) => menu.id === id);
  assert.equal(hits.length, 1, 'expected exactly one menu contribution ' + id);
  return hits[0];
}

/* ------------------------------------------------------------------ *
 * 1. Dictionaries, copy table, CSS invariants
 * ------------------------------------------------------------------ */

await test('zh/en dictionaries share the same key set and placeholders', () => {
  const zhKeys = Object.keys(hook.ZH).sort();
  const enKeys = Object.keys(hook.EN).sort();
  assert.deepEqual(enKeys, zhKeys);
  for (const key of zhKeys) {
    assert.equal(typeof hook.ZH[key], 'string', 'zh value for ' + key);
    assert.equal(typeof hook.EN[key], 'string', 'en value for ' + key);
    assert.ok(hook.ZH[key].trim().length > 0, 'empty zh value for ' + key);
    assert.ok(hook.EN[key].trim().length > 0, 'empty en value for ' + key);
    const zhParams = (hook.ZH[key].match(/\{(\w+)\}/g) || []).sort();
    const enParams = (hook.EN[key].match(/\{(\w+)\}/g) || []).sort();
    assert.deepEqual(enParams, zhParams, 'placeholder mismatch for ' + key);
  }
});

await test('copy table keys from DESIGN.md exist in both dictionaries', () => {
  const required = [
    'menu.deleteSession', 'menu.cleanupWorkspace',
    'dialog.delete.title', 'dialog.delete.desc', 'dialog.delete.action',
    'dialog.running.title', 'dialog.running.desc', 'dialog.running.action',
    'dialog.current.title', 'dialog.current.note',
    'dialog.subagentsNote', 'dialog.schedulesNote',
    'dialog.purge.title', 'dialog.purge.desc', 'dialog.purge.action',
    'dialog.empty.title', 'dialog.empty.desc', 'dialog.empty.action',
    'dialog.close', 'dialog.cancel',
    'dialog.pendingDelete', 'dialog.pendingStop', 'dialog.pendingPurge', 'dialog.pendingEmpty',
    'activity.label', 'activity.turn',
    'activity.subagents.one', 'activity.subagents.other',
    'activity.jobs.one', 'activity.jobs.other',
    'activity.schedules.one', 'activity.schedules.other',
    'activity.other.one', 'activity.other.other',
    'toast.trashed', 'toast.stoppedAndTrashed', 'toast.undo', 'toast.or', 'toast.openTrash',
    'toast.restored', 'toast.purged', 'toast.emptied', 'toast.undoFailed', 'toast.deleteFailed',
    'trash.nav', 'trash.title', 'trash.desc', 'trash.clear', 'trash.restore', 'trash.purge',
    'trash.sessions.one', 'trash.sessions.other', 'trash.subagents.one', 'trash.subagents.other',
    'trash.meta', 'trash.expiringSoon', 'trash.partial', 'trash.foot',
    'trash.empty.title', 'trash.empty.sub', 'trash.empty.back',
    'trash.error.load', 'trash.error.restore', 'trash.error.purge', 'trash.retry',
    'meta.title', 'meta.description',
  ];
  for (const key of required) {
    assert.ok(Object.prototype.hasOwnProperty.call(hook.ZH, key), 'missing zh key ' + key);
    assert.ok(Object.prototype.hasOwnProperty.call(hook.EN, key), 'missing en key ' + key);
  }
});

await test('every literal t() key in client.js exists in both dictionaries', () => {
  const keys = new Set();
  // Skip `t('error.' + bare)` style concatenations; those are covered by ERROR_KEYS.
  const literal = /\bt(?:Bound)?\(\s*'([^']+)'(?!\s*\+)|\btRef\.current\(\s*'([^']+)'/g;
  let match;
  while ((match = literal.exec(source)) !== null) {
    keys.add(match[1] || match[2]);
  }
  assert.ok(keys.size > 60, 'expected many literal translate keys, got ' + keys.size);
  for (const key of keys) {
    assert.ok(Object.prototype.hasOwnProperty.call(hook.ZH, key), 'literal key missing from zh: ' + key);
    assert.ok(Object.prototype.hasOwnProperty.call(hook.EN, key), 'literal key missing from en: ' + key);
  }
  const pluralBases = new Set([
    'trash.sessions', 'trash.subagents',
    'activity.subagents', 'activity.jobs', 'activity.schedules', 'activity.other',
  ]);
  const pluralRe = /pluralKey\(\s*'([^']+)'/g;
  while ((match = pluralRe.exec(source)) !== null) pluralBases.add(match[1]);
  for (const base of pluralBases) {
    for (const suffix of ['.one', '.other']) {
      assert.ok(Object.prototype.hasOwnProperty.call(hook.ZH, base + suffix), 'missing zh plural key ' + base + suffix);
      assert.ok(Object.prototype.hasOwnProperty.call(hook.EN, base + suffix), 'missing en plural key ' + base + suffix);
    }
  }
});

await test('every mapped error code has localized copy', () => {
  for (const code of hook.ERROR_KEYS) {
    assert.ok(Object.prototype.hasOwnProperty.call(hook.ZH, 'error.' + code), 'missing zh error.' + code);
    assert.ok(Object.prototype.hasOwnProperty.call(hook.EN, 'error.' + code), 'missing en error.' + code);
  }
  assert.ok(Object.prototype.hasOwnProperty.call(hook.ZH, 'error.stop-timeout.plain'));
  assert.ok(Object.prototype.hasOwnProperty.call(hook.EN, 'error.stop-timeout.plain'));
});

await test('CSS selectors are all dsh-sd- prefixed and colors come from tokens', () => {
  const css = hook.CSS;
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [];
  const re = /([^{}]+)\{/g;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    const prelude = match[1].trim();
    if (prelude === '') continue;
    if (prelude.startsWith('@')) continue;
    if (prelude === 'from' || prelude === 'to') continue;
    const preludeParts = prelude.split(',').map((part) => part.trim());
    // Keyframe stop lists such as `0%, 100%` are not selectors.
    if (preludeParts.every((part) => part === 'from' || part === 'to' || /^\d+(\.\d+)?%$/.test(part))) continue;
    for (const part of preludeParts) selectors.push(part);
  }
  assert.ok(selectors.length > 70, 'expected a substantial stylesheet, got ' + selectors.length + ' selectors');
  for (const selector of selectors) {
    assert.ok(selector.startsWith('.dsh-sd-'), 'selector must start with .dsh-sd-: ' + selector);
    assert.ok(!/\.(dst-|dsd-|dsh-trash-)/.test(selector), 'foreign prefix leaked: ' + selector);
    // Every selector is scoped under a .dsh-sd- class, so no global element / host rule can leak.
    assert.ok(!/^[a-z]/i.test(selector), 'unscoped selector: ' + selector);
  }
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stripped), false, 'hard-coded hex color found in CSS');
  assert.equal(/\brgba?\(/.test(stripped), false, 'hard-coded rgb()/rgba() color found in CSS');
  assert.equal(/\bhsla?\(/.test(stripped), false, 'hard-coded hsl() color found in CSS');
  for (const token of [
    '--dsw-alias-bg-mask-1', '--dsw-alias-bg-layer-2', '--dsw-elevation-prominent',
    '--dsw-alias-toast-bg', '--dsw-alias-toast-label', '--dsw-alias-toast-action',
    '--dsw-alias-state-error-primary', '--dsw-alias-state-warn-primary',
    '--dsw-alias-state-warn-label', '--dsw-alias-state-success-primary',
    '--dsw-alias-bg-skeleton', '--dsw-specific-sidebar-fill',
    '--dsw-alias-interactive-bg-hover', '--dsw-alias-border-l3', '--dsw-alias-border-l4',
    '--dsw-radius-panel', '--dsw-radius-lg', '--dsw-radius-md', '--dsw-radius-sm', '--dsw-radius-xs',
    '--dsw-shadow-lv3', '--dsw-alias-label-primary-foreground',
  ]) {
    assert.ok(css.includes(token), 'CSS should use token ' + token);
  }
  assert.ok(css.includes('--dsh-button-outline-color:var(--dsw-alias-state-error-primary)'));
  assert.ok(css.includes('prefers-reduced-motion'));
  assert.ok(css.includes('@keyframes dsh-sd-enter'));
  assert.ok(css.includes('@keyframes dsh-sd-toast-fade'));
  assert.ok(css.includes('@keyframes dsh-sd-pulse'));
  assert.ok(css.includes('--dsh-sd-toast-hold'));
  assert.ok(css.includes('z-index:1100'));
  assert.ok(css.includes('z-index:1000'));
});

/* ------------------------------------------------------------------ *
 * 2. Pure helpers
 * ------------------------------------------------------------------ */

await test('formatDateTime / computeRemainingDays / formatBytes', () => {
  const stamp = new Date(2026, 11, 16, 9, 5, 0).getTime();
  assert.equal(hook.formatDateTime(stamp), '2026-12-16 09:05');
  assert.equal(hook.formatDateTime(new Date(2027, 0, 2, 23, 59).getTime()), '2027-01-02 23:59');
  assert.equal(hook.formatDateTime(undefined), '');
  assert.equal(hook.formatDateTime(Number.NaN), '');
  assert.equal(hook.formatDateTime('nope'), '');

  const now = 1_800_000_000_000;
  assert.equal(hook.computeRemainingDays(now + 6.2 * 86400000, now), 7);
  assert.equal(hook.computeRemainingDays(now + 2 * 86400000, now), 2);
  assert.equal(hook.computeRemainingDays(now + 1, now), 1);
  assert.equal(hook.computeRemainingDays(now, now), 0);
  assert.equal(hook.computeRemainingDays(now - 5 * 86400000, now), 0);
  assert.equal(hook.computeRemainingDays(undefined, now), 0);

  assert.equal(hook.formatBytes(0), '');
  assert.equal(hook.formatBytes(-3), '');
  assert.equal(hook.formatBytes(undefined), '');
  assert.equal(hook.formatBytes(512), '512 B');
  assert.equal(hook.formatBytes(1536), '1.5 KB');
  assert.equal(hook.formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(hook.formatBytes(150 * 1024 * 1024), '150 MB');
});

await test('trash data helpers: countTrashSessions / normalizeTrashData / collectTitles', () => {
  const batches = [
    { batchId: 'b1', sessionCount: 3 },
    { batchId: 'b2', sessionCount: 2, invalid: true },
    { batchId: 'b3' },
  ];
  assert.equal(hook.countTrashSessions(batches), 3 + 1);
  assert.equal(hook.countTrashSessions(batches, { includeInvalid: true }), 3 + 2 + 1);
  assert.equal(hook.countTrashSessions(null), 0);
  assert.equal(hook.emptyOutcomeKind({ failed: [], warnings: [] }), 'clean');
  assert.equal(hook.emptyOutcomeKind(undefined), 'clean');
  assert.equal(hook.emptyOutcomeKind({ failed: [{ batchId: 'b1' }], warnings: [] }), 'partial');
  assert.equal(hook.emptyOutcomeKind({ failed: [], warnings: [{ code: 'session-delete/skip-invalid-batch' }] }), 'skipped');
  assert.equal(hook.emptyOutcomeKind({ failed: [{ batchId: 'b1' }], warnings: [{ code: 'x' }] }), 'partial');

  const normalized = hook.normalizeTrashData({ retentionDays: 9, total: 5, batches: [null, { batchId: 'b1' }, 'x'] });
  assert.equal(normalized.retentionDays, 9);
  assert.equal(normalized.total, 5);
  assert.equal(normalized.batches.length, 1);
  assert.deepEqual(hook.normalizeTrashData(undefined), { retentionDays: 7, total: 0, batches: [] });
  assert.equal(hook.normalizeTrashData({ retentionDays: 0 }).retentionDays, 7);

  assert.deepEqual(hook.collectTitles({ s1: { displayTitle: '一' }, s2: { displayTitle: '' }, s3: {} }), { s1: '一' });
  assert.deepEqual(hook.collectTitles(undefined), {});

  assert.deepEqual(hook.normalizeTarget({ kind: 'session', value: { sessionId: 's1' } }), { sessionId: 's1' });
  assert.deepEqual(hook.normalizeTarget({ sessionId: 's1' }), { sessionId: 's1' });
  assert.deepEqual(hook.normalizeTarget(null), {});
});

await test('workspace plan normalization and selection helpers', () => {
  const plan = hook.normalizeWorkspacePlan({
    workspace: { workspaceId: 'w1', title: '项目', path: 'C:/p' },
    sessions: [
      { sessionId: 's1', archived: true, running: true, subagentsCount: 2, bytes: 2048, canDelete: true, blockers: [] },
      { sessionId: 's2', title: '显式标题', canDelete: false, blockers: [{ code: 'session-delete/live-session', message: 'x' }] },
      null,
      { sessionId: 's3', title: '服务端标题' },
    ],
  }, { s1: '客户端标题', s2: '客户端二', s3: '客户端三' });
  assert.equal(plan.workspace.title, '项目');
  assert.equal(plan.sessions.length, 3);
  assert.equal(plan.sessions[0].title, '客户端标题');
  assert.equal(plan.sessions[0].archived, true);
  assert.equal(plan.sessions[0].running, true);
  assert.equal(plan.sessions[0].subagentsCount, 2);
  assert.equal(plan.sessions[0].bytes, 2048);
  assert.equal(plan.sessions[1].title, '显式标题');
  assert.equal(plan.sessions[1].canDelete, false);
  assert.equal(plan.sessions[1].blockers.length, 1);
  assert.equal(plan.sessions[2].title, '服务端标题');
  assert.equal(plan.sessions[2].canDelete, true);
  assert.equal(plan.sessions[2].subagentsCount, 0);

  assert.deepEqual(hook.selectableIds(plan.sessions), ['s1', 's3']);
  assert.deepEqual(hook.toggleSelection([], 's1', ['s1', 's3']), ['s1']);
  assert.deepEqual(hook.toggleSelection(['s1'], 's1', ['s1', 's3']), []);
  assert.deepEqual(hook.toggleSelection([], 's2', ['s1', 's3']), []);
  assert.deepEqual(hook.computeSelectAll(['s1', 's3'], ['s1']), { allSelected: false, someSelected: true, count: 1 });
  assert.deepEqual(hook.computeSelectAll(['s1', 's3'], ['s1', 's3']), { allSelected: true, someSelected: true, count: 2 });
  assert.deepEqual(hook.computeSelectAll([], []), { allSelected: false, someSelected: false, count: 0 });
  assert.deepEqual(hook.computeSelectAll(['s1'], ['other']), { allSelected: false, someSelected: false, count: 0 });

  assert.deepEqual(hook.normalizeWorkspacePlan(undefined, {}), { workspace: null, sessions: [] });
});

await test('buildActivityItems: grouped lines, order, plural forms, id fallback', () => {
  const activity = [
    { kind: 'schedule', items: [{ id: 'sched1' }] },
    { kind: 'subagent', items: [{ id: 'a', label: 'Alpha' }, { id: 'b' }] },
    { kind: 'turn', items: [] },
    { kind: 'custom', items: [{ id: 'c1' }, { id: 'c2' }] },
    { kind: 'job', items: [{ id: 'j1', label: 'Build' }, { id: 'j2' }] },
  ];
  assert.deepEqual(hook.buildActivityItems(activity, tZh), [
    '进行中的回合',
    '2 个运行中的子智能体：Alpha、b',
    '2 个后台任务：Build、j2',
    '1 条定时提醒：sched1',
    '2 项其他工作（custom）',
  ]);
  assert.deepEqual(hook.buildActivityItems(activity, tEn), [
    'The turn in progress',
    '2 running subagents: Alpha, b',
    '2 background jobs: Build, j2',
    '1 scheduled reminder: sched1',
    '2 other items of work (custom)',
  ]);
  const single = [
    { kind: 'subagent', items: [{ id: 'a' }] },
    { kind: 'job', items: [{ id: 'j' }] },
    { kind: 'schedule', items: [{ id: 'q' }] },
    { kind: 'odd', items: [{ id: 'o' }] },
  ];
  assert.deepEqual(hook.buildActivityItems(single, tEn), [
    '1 running subagent: a',
    '1 background job: j',
    '1 scheduled reminder: q',
    '1 other item of work (odd)',
  ]);
  assert.deepEqual(hook.buildActivityItems([], tZh), []);
  assert.deepEqual(hook.buildActivityItems(null, tZh), []);
  // An item without id/label falls back to the localized "unnamed" marker.
  assert.deepEqual(hook.buildActivityItems([{ kind: 'job', items: [{}] }], tZh), ['1 个后台任务：未命名']);
  // Unknown entries with no items are not listed.
  assert.deepEqual(hook.buildActivityItems([{ kind: 'mystery', items: [] }], tZh), []);
});

await test('buildDeleteDialogModel: form A (idle)', () => {
  const plan = {
    sessionId: 's1', title: '会话回收站设计', running: false, activity: [],
    subagents: { count: 2, items: [] }, schedules: { activeCount: 1, otherCount: 1 },
    retentionDays: 7, canDelete: true, blockers: [],
  };
  const model = hook.buildDeleteDialogModel(plan, { current: false, t: tZh });
  assert.equal(model.form, 'A');
  assert.equal(model.running, false);
  assert.equal(model.title, '删除会话');
  assert.equal(model.description, '“会话回收站设计”将移入回收站，7 天内可恢复。');
  assert.equal(model.actionLabel, '删除会话');
  assert.equal(model.pendingLabel, '正在删除会话…');
  assert.deepEqual(model.activityItems, []);
  assert.deepEqual(model.notes, [
    '子代理会话会随同一批移入回收站。',
    '指向该会话的 2 条定时提醒会被取消，恢复时不会自动重建。',
  ]);
  assert.equal(model.canDelete, true);
  assert.equal(model.blockerText, '');

  const en = hook.buildDeleteDialogModel(plan, { current: false, t: tEn });
  assert.equal(en.title, 'Delete session');
  assert.equal(en.description, '“会话回收站设计” will be moved to the recycle bin and can be restored for 7 days.');
  assert.equal(en.notes[1], '2 scheduled reminders targeting this session will be removed and will not be restored.');

  const quiet = hook.buildDeleteDialogModel({ sessionId: 's1', title: 'T', canDelete: true }, { t: tZh });
  assert.equal(quiet.description, '“T”将移入回收站，7 天内可恢复。');
  assert.deepEqual(quiet.notes, []);

  const fallback = hook.buildDeleteDialogModel({ sessionId: 's9', retentionDays: 3 }, { t: tEn, fallbackTitle: 'From menu' });
  assert.equal(fallback.description, '“From menu” will be moved to the recycle bin and can be restored for 3 days.');
});

await test('buildDeleteDialogModel: form B (running) with activity + notes', () => {
  const plan = {
    sessionId: 's1', title: '修复 Windows 沙箱 ACL', running: true,
    activity: [
      { kind: 'turn', items: [] },
      { kind: 'subagent', items: [{ id: 'a', label: '调研插件' }, { id: 'b', label: '验证权限' }] },
      { kind: 'job', items: [{ id: 'j1', label: '构建' }] },
      { kind: 'schedule', items: [{ id: 'q', label: '每日检查' }] },
    ],
    subagents: { count: 2, items: [] }, schedules: { activeCount: 1, otherCount: 0 },
    retentionDays: 7, canDelete: true, blockers: [],
  };
  const model = hook.buildDeleteDialogModel(plan, { current: false, t: tZh });
  assert.equal(model.form, 'B');
  assert.equal(model.running, true);
  assert.equal(model.title, '停止并删除此会话？');
  assert.equal(model.description, '“修复 Windows 沙箱 ACL”仍有正在进行的工作。删除会先停止这些工作；会话将移入回收站，可在 7 天内恢复，被停止的工作不会自动继续。');
  assert.equal(model.actionLabel, '停止并删除');
  assert.equal(model.pendingLabel, '正在停止并删除…');
  assert.deepEqual(model.activityItems, [
    '进行中的回合',
    '2 个运行中的子智能体：调研插件、验证权限',
    '1 个后台任务：构建',
    '1 条定时提醒：每日检查',
  ]);
  assert.deepEqual(model.notes, [
    '子代理会话会随同一批移入回收站。',
    '指向该会话的 1 条定时提醒会被取消，恢复时不会自动重建。',
  ]);
  const en = hook.buildDeleteDialogModel(plan, { current: false, t: tEn });
  assert.equal(en.title, 'Stop and delete this session?');
  assert.equal(en.actionLabel, 'Stop and delete');
  assert.equal(en.pendingLabel, 'Stopping and deleting…');
  // Activity present without a running flag still counts as running work.
  const byActivity = hook.buildDeleteDialogModel({ sessionId: 's', title: 'T', activity: [{ kind: 'turn', items: [] }] }, { t: tZh });
  assert.equal(byActivity.form, 'B');
});

await test('buildDeleteDialogModel: form C (current session), with and without running work', () => {
  const idle = {
    sessionId: 's1', title: '会话回收站设计', running: false, activity: [],
    subagents: { count: 0, items: [] }, schedules: { activeCount: 0, otherCount: 0 },
    retentionDays: 7, canDelete: true, blockers: [],
  };
  const model = hook.buildDeleteDialogModel(idle, { current: true, t: tZh });
  assert.equal(model.form, 'C');
  assert.equal(model.title, '删除当前会话？');
  assert.equal(model.description, '“会话回收站设计”将移入回收站，7 天内可恢复。');
  assert.equal(model.actionLabel, '删除会话');
  assert.equal(model.pendingLabel, '正在删除会话…');
  assert.deepEqual(model.notes, ['此会话当前已打开，删除后将返回新会话页面。']);

  const running = {
    ...idle, running: true, activity: [{ kind: 'turn', items: [] }],
  };
  const busyModel = hook.buildDeleteDialogModel(running, { current: true, t: tZh });
  assert.equal(busyModel.form, 'C');
  assert.equal(busyModel.title, '删除当前会话？');
  assert.match(busyModel.description, /仍有正在进行的工作/);
  assert.equal(busyModel.actionLabel, '停止并删除');
  assert.equal(busyModel.pendingLabel, '正在停止并删除…');
  assert.deepEqual(busyModel.activityItems, ['进行中的回合']);
  assert.ok(busyModel.notes.includes('此会话当前已打开，删除后将返回新会话页面。'));
});

await test('buildDeleteDialogModel: blockers and canDelete=false', () => {
  const blocked = hook.buildDeleteDialogModel({
    sessionId: 's1', title: 'T', running: false, canDelete: false,
    blockers: [
      { code: 'session-delete/live-session', message: 'live' },
      { code: 'session-delete/active-work', message: 'active' },
      { code: 'session-delete/live-session', message: 'dup' },
    ],
  }, { t: tZh });
  assert.equal(blocked.canDelete, false);
  assert.equal(blocked.blockerText, '会话仍在运行或被占用，暂时无法删除。 会话仍有进行中的工作，无法删除。');
  const blockedEn = hook.buildDeleteDialogModel({
    sessionId: 's1', title: 'T', canDelete: false,
    blockers: [{ code: 'session-delete/forbidden', message: 'nope' }],
  }, { t: tEn });
  assert.equal(blockedEn.blockerText, 'You don’t have permission to do this.');
  const unknown = hook.buildDeleteDialogModel({
    sessionId: 's1', title: 'T', canDelete: false,
    blockers: [{ code: 'session-delete/future-code', message: 'Wire reason' }],
  }, { t: tZh });
  assert.equal(unknown.blockerText, 'Wire reason');
  const noBlockers = hook.buildDeleteDialogModel({ sessionId: 's1', title: 'T', canDelete: false }, { t: tZh });
  assert.equal(noBlockers.blockerText, '当前无法删除此会话。');
});

await test('buildTrashRowView: meta parts, expiry emphasis, subagents, invalid/partial', () => {
  const now = 1_800_000_000_000;
  const deletedAt = new Date(2026, 11, 16, 12, 30).getTime();
  const batch = {
    batchId: 'b1', title: '会话回收站设计', workspaceTitle: 'dsh_design', deletedAt,
    expiresAt: now + 1.2 * 86400000, retentionDays: 7, sessionCount: 3, subagentCount: 2,
    warnings: [{ code: 'session-delete/files-remaining' }], invalid: false,
  };
  const view = hook.buildTrashRowView(batch, { now, t: tZh });
  assert.equal(view.title, '会话回收站设计');
  assert.equal(view.sessionCountLabel, '3 个会话');
  assert.equal(view.remainingDays, 2);
  assert.equal(view.expiringSoon, true);
  assert.deepEqual(view.metaParts.map((part) => part.key), ['workspace', 'deletedAt', 'days', 'subagents']);
  assert.equal(view.metaParts[0].text, '原工作区 dsh_design');
  assert.equal(view.metaParts[1].text, '删除于 2026-12-16 12:30');
  assert.equal(view.metaParts[2].text, '剩余 2 天');
  assert.equal(view.metaParts[2].danger, true);
  assert.equal(view.metaParts[3].text, '含 2 个子智能体会话');
  assert.equal(view.partial, true);
  assert.equal(view.invalid, false);
  assert.equal(view.canRestore, true);
  assert.equal(view.canPurge, true);

  const en = hook.buildTrashRowView(batch, { now, t: tEn });
  assert.equal(en.sessionCountLabel, '3 sessions');
  assert.equal(en.metaParts[0].text, 'Original workspace: dsh_design');
  assert.equal(en.metaParts[3].text, 'incl. 2 subagent sessions');

  const later = hook.buildTrashRowView({
    batchId: 'b2', title: '', workspaceTitle: null, deletedAt: null, expiresAt: now + 5.5 * 86400000,
    sessionCount: 1, subagentCount: 0,
  }, { now, t: tZh });
  assert.equal(later.title, '未命名会话');
  assert.equal(later.sessionCountLabel, '1 个会话');
  assert.equal(later.metaParts[0].text, '原工作区 未分组');
  assert.equal(later.metaParts[1].text, '删除于 ');
  assert.equal(later.remainingDays, 6);
  assert.equal(later.expiringSoon, false);
  assert.equal(later.metaParts.length, 3);
  assert.equal(later.partial, false);

  const invalid = hook.buildTrashRowView({
    batchId: 'b3', invalid: true,
    warnings: [{ code: 'session-delete/invalid-batch' }, { code: 'session-delete/schema' }],
  }, { now, t: tZh });
  assert.equal(invalid.invalid, true);
  assert.equal(invalid.partial, false, 'invalid batches must not be labelled as residual files');
  assert.equal(invalid.canRestore, false);
  assert.equal(invalid.canPurge, false);
  assert.equal(invalid.expiringSoon, true);
  assert.equal(invalid.remainingDays, 0);

  // Non-file warnings (registry/schedule audit) must not be shown as "部分文件未清理".
  const otherWarnings = hook.buildTrashRowView({
    batchId: 'b4', warnings: [{ code: 'session-delete/schedule-cleanup-failed' }],
  }, { now, t: tZh });
  assert.equal(otherWarnings.partial, false);
  const plainCodes = hook.buildTrashRowView({ batchId: 'b5', warnings: ['session-delete/files-remaining'] }, { now, t: tZh });
  assert.equal(plainCodes.partial, true);
});

await test('describeError: known codes, stop-timeout details, unknown fallback, forbidden/network', () => {
  for (const code of hook.ERROR_KEYS) {
    const error = { code: 'session-delete/' + code, message: 'wire message' };
    if (code === 'stop-timeout') {
      assert.equal(hook.describeError(tZh, error, 'toast.deleteFailed'), '停止会话超时，未做任何更改。');
      assert.equal(hook.describeError(tZh, { code: 'session-delete/stop-timeout', details: { timeoutMs: 15000 } }, 'toast.deleteFailed'), '停止会话超时（15 秒），未做任何更改。');
      assert.equal(hook.describeError(tEn, { code: 'session-delete/stop-timeout', details: { timeoutMs: 15000 } }, 'toast.deleteFailed'), 'Stopping the session timed out after 15s; nothing was changed.');
      continue;
    }
    assert.equal(hook.describeError(tZh, error, 'toast.deleteFailed'), tZh('error.' + code), 'zh mapping for ' + code);
    assert.equal(hook.describeError(tEn, error, 'toast.deleteFailed'), tEn('error.' + code), 'en mapping for ' + code);
  }
  assert.equal(hook.describeError(tZh, { code: 'session-delete/mystery', message: 'boom' }, 'toast.deleteFailed'), '删除失败：boom');
  assert.equal(hook.describeError(tEn, { code: 'session-delete/mystery', message: 'boom' }, 'toast.deleteFailed'), 'Delete failed: boom');
  assert.equal(hook.describeError(tZh, { code: 'session-delete/mystery', message: 'boom' }, null), 'boom');
  assert.equal(hook.describeError(tZh, { code: 'session-delete/mystery' }, 'toast.deleteFailed'), '删除失败：未知错误');
  assert.equal(hook.describeError(tZh, { code: 'restore-conflict' }, null), '会话已存在或正在运行，无法恢复。');
  assert.equal(hook.describeError(tZh, 'session-delete/forbidden', null), '没有权限执行此操作。');
  assert.equal(hook.describeError(tEn, { code: 'session-delete/future', message: '' }, 'trash.error.restore'), 'Restore failed: Unknown error');
  assert.equal(hook.isBareCode({ code: 'session-delete/not-found' }, 'not-found'), true);
  assert.equal(hook.isBareCode({ code: 'not-found' }, 'not-found'), true);
  assert.equal(hook.isForbidden({ code: 'session-delete/forbidden' }), true);
  assert.equal(hook.isForbidden({ code: 'session-delete/internal' }), false);
  assert.equal(hook.bareErrorCode('session-delete/live-session'), 'live-session');
  assert.equal(hook.bareErrorCode('busy'), 'busy');
  assert.equal(hook.errorBare(null), '');
});

await test('blockerText dedupes and falls back', () => {
  assert.equal(hook.blockerText([
    { code: 'session-delete/busy' },
    { code: 'session-delete/busy' },
    { code: 'session-delete/live-session' },
  ], tZh), '操作正忙，请稍后重试。 会话仍在运行或被占用，暂时无法删除。');
  assert.equal(hook.blockerText([], tZh), '当前无法删除此会话。');
  assert.equal(hook.blockerText(undefined, tEn), 'This session can’t be deleted right now.');
  assert.equal(hook.blockerText([{ code: 'session-delete/x', message: 'detail' }], tZh), 'detail');
});

/* ------------------------------------------------------------------ *
 * 3. Transport / error envelope / NDJSON
 * ------------------------------------------------------------------ */

await test('transport: JSON envelope, request shape, URL and fetch options', async () => {
  const { fetchImpl, calls } = captureFetch((call) => {
    if (call.body.op === 'plan') return makeResponse({ body: { ok: true, value: { title: 'T', canDelete: true } } });
    if (call.body.op === 'delete') return makeResponse({ body: { ok: true, value: { sessionId: 's1', batchId: 'b1' } } });
    if (call.body.op === 'workspacePlan') return makeResponse({ body: { ok: true, value: { workspace: {}, sessions: [] } } });
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'restore') return makeResponse({ body: { ok: true, value: { batchId: 'b1', restored: ['s1'] } } });
    if (call.body.op === 'purge') return makeResponse({ body: { ok: true, value: { batchId: 'b1', purged: true } } });
    if (call.body.op === 'empty') return makeResponse({ body: { ok: true, value: { purgedBatches: 1, purgedSessions: 2, failed: [] } } });
    throw new Error('unexpected op ' + call.body.op);
  });
  const api = hook.createTransport({ fetchImpl, baseURI: 'http://127.0.0.1:18014/' });

  const plan = await api.plan({ sessionId: 's1', displayTitle: 'T' });
  assert.deepEqual(plan, { title: 'T', canDelete: true });
  assert.equal(calls[0].url, 'http://127.0.0.1:18014/api/session-delete');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers.accept, undefined);
  assert.deepEqual(calls[0].body, { op: 'plan', sessionId: 's1', displayTitle: 'T' });

  await api.plan({ sessionId: 's1' });
  assert.deepEqual(calls[1].body, { op: 'plan', sessionId: 's1' });

  await api.deleteSession({ sessionId: 's1', displayTitle: 'T', stopActivity: true });
  assert.deepEqual(calls[2].body, { op: 'delete', sessionId: 's1', displayTitle: 'T', stopActivity: true, includeSubagents: true });

  await api.deleteSession({ sessionId: 's1' });
  assert.deepEqual(calls[3].body, { op: 'delete', sessionId: 's1', includeSubagents: true });

  await api.workspacePlan({ workspaceId: 'w1', titles: { s1: 'T' } });
  assert.deepEqual(calls[4].body, { op: 'workspacePlan', workspaceId: 'w1', titles: { s1: 'T' } });

  await api.listTrash();
  assert.deepEqual(calls[5].body, { op: 'listTrash' });

  await api.restore({ batchId: 'b1' });
  assert.deepEqual(calls[6].body, { op: 'restore', batchId: 'b1' });

  await api.purge({ batchId: 'b1' });
  assert.deepEqual(calls[7].body, { op: 'purge', batchId: 'b1', confirm: true });

  await api.empty();
  assert.deepEqual(calls[8].body, { op: 'empty', confirm: true });
});

await test('transport: error envelope, 403, HTTP failures, network, non-JSON', async () => {
  const makeApi = (handler) => hook.createTransport({ fetchImpl: async (url, init) => handler(url, init), baseURI: 'http://h/' });

  const envelope = await rejection(makeApi(() => makeResponse({
    body: { ok: false, error: { code: 'session-delete/restore-conflict', message: 'conflict', details: { conflictingSessionIds: ['s1'] } } },
  })).restore({ batchId: 'b1' }));
  assert.equal(envelope.name, 'SessionDeleteError');
  assert.equal(envelope.code, 'session-delete/restore-conflict');
  assert.equal(envelope.message, 'conflict');
  assert.deepEqual(envelope.details, { conflictingSessionIds: ['s1'] });
  assert.equal(envelope.status, 200);
  assert.equal(hook.describeError(tZh, envelope, 'trash.error.restore'), '会话已存在或正在运行，无法恢复。');

  const forbidden = await rejection(makeApi(() => makeResponse({ status: 403, body: undefined })).listTrash());
  assert.equal(forbidden.code, 'session-delete/forbidden');
  assert.equal(hook.describeError(tZh, forbidden, null), '没有权限执行此操作。');

  const badRequest = await rejection(makeApi(() => makeResponse({
    status: 400,
    body: { ok: false, error: { code: 'session-delete/bad-request', message: 'bad', details: { field: 'op' } } },
  })).listTrash());
  assert.equal(badRequest.code, 'session-delete/bad-request');
  assert.equal(badRequest.status, 400);

  const serverError = await rejection(makeApi(() => makeResponse({ status: 500, body: undefined })).listTrash());
  assert.equal(serverError.code, 'session-delete/internal');
  assert.equal(serverError.status, 500);

  const network = await rejection(makeApi(() => { throw new TypeError('Failed to fetch'); }).listTrash());
  assert.equal(network.code, 'session-delete/network');
  assert.equal(hook.describeError(tEn, network, null), 'Network error. Check your connection and try again.');

  const garbage = await rejection(makeApi(() => makeResponse({ body: undefined })).listTrash());
  assert.equal(garbage.code, 'session-delete/invalid-response');

  const wrongOk = await rejection(makeApi(() => makeResponse({ body: { ok: 'yes' } })).listTrash());
  assert.equal(wrongOk.code, 'session-delete/invalid-response');
});

await test('transport: deleteBatch NDJSON stream (chunked, CRLF, malformed line, no trailing newline)', async () => {
  const full = '{"type":"item","sessionId":"s1","ok":true,"batchId":"b1","expiresAt":1797999492000}\r\n'
    + '{"type":"item","sessionId":"s2","ok":false,"error":{"code":"session-delete/stop-timeout","message":"slow","details":{"timeoutMs":15000}}}\n'
    + 'this line is not json\n'
    + '{"type":"done","deleted":1,"failed":1}';
  const chunks = [full.slice(0, 13), full.slice(13, 77), full.slice(77, 150), full.slice(150)];
  const seen = [];
  const captured = captureFetch(() => makeStreamResponse({ chunks }));
  const api = hook.createTransport({ fetchImpl: captured.fetchImpl, baseURI: 'http://127.0.0.1:18014/' });
  const run = await api.deleteBatch(['s1', 's2'], {
    titles: { s1: '一', s2: '二' },
    onEvent: (event) => { seen.push(event.type + ':' + (event.sessionId || '')); },
  });
  assert.equal(captured.calls.length, 1);
  assert.equal(captured.calls[0].init.headers.accept, 'application/x-ndjson');
  assert.equal(captured.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(captured.calls[0].body, {
    op: 'deleteBatch', sessionIds: ['s1', 's2'], stopActivity: true, titles: { s1: '一', s2: '二' },
  });
  assert.deepEqual(seen, ['item:s1', 'item:s2', 'done:']);
  assert.equal(run.items.length, 2);
  assert.equal(run.items[0].ok, true);
  assert.equal(run.items[0].batchId, 'b1');
  assert.equal(run.items[1].ok, false);
  assert.equal(run.items[1].error.code, 'session-delete/stop-timeout');
  assert.deepEqual(run.done, { type: 'done', deleted: 1, failed: 1 });
  assert.equal(run.malformed, 1);
  assert.equal(run.events.length, 3);
});

await test('transport: deleteBatch text fallback and aggregate JSON fallback', async () => {
  const textResponse = () => {
    const text = '{"type":"item","sessionId":"s1","ok":true,"batchId":"b1","expiresAt":1}\n{"type":"done","deleted":1,"failed":0}';
    return {
      ok: true, status: 200, statusText: 'OK',
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/x-ndjson' : null) },
      json: async () => { throw new SyntaxError('no json'); },
      text: async () => text,
      body: null,
    };
  };
  const api1 = hook.createTransport({ fetchImpl: async () => textResponse(), baseURI: 'http://h/' });
  const run1 = await api1.deleteBatch(['s1']);
  assert.equal(run1.items.length, 1);
  assert.equal(run1.items[0].sessionId, 's1');
  assert.deepEqual(run1.done, { type: 'done', deleted: 1, failed: 0 });

  const aggregate = {
    ok: true, status: 200, statusText: 'OK',
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => ({
      ok: true,
      value: {
        results: [
          { sessionId: 's1', ok: true, batchId: 'b1', expiresAt: 99 },
          { sessionId: 's2', ok: false, error: { code: 'session-delete/busy', message: 'busy' } },
        ],
        deleted: 1, failed: 1,
      },
    }),
    text: async () => '',
    body: null,
  };
  const events = [];
  const api2 = hook.createTransport({ fetchImpl: async () => aggregate, baseURI: 'http://h/' });
  const run2 = await api2.deleteBatch(['s1', 's2'], { onEvent: (event) => events.push(event.type) });
  assert.deepEqual(events, ['item', 'item', 'done']);
  assert.equal(run2.items.length, 2);
  assert.equal(run2.items[1].ok, false);
  assert.equal(run2.items[1].error.code, 'session-delete/busy');
  assert.deepEqual(run2.done, { type: 'done', deleted: 1, failed: 1 });
});

await test('transport: deleteBatch stream interruption, HTTP error and non-NDJSON envelope', async () => {
  const interrupted = hook.createTransport({
    fetchImpl: async () => makeStreamResponse({
      chunks: ['{"type":"item","sessionId":"s1","ok":true,"batchId":"b1","expiresAt":1}\n', 'never read'],
      failAfter: 1,
    }),
    baseURI: 'http://h/',
  });
  const seen = [];
  const error = await rejection(interrupted.deleteBatch(['s1', 's2'], { onEvent: (event) => seen.push(event.sessionId) }));
  assert.equal(error.code, 'session-delete/incomplete');
  assert.deepEqual(seen, ['s1']);

  const forbidden = hook.createTransport({
    fetchImpl: async () => makeResponse({ status: 403, body: undefined }),
    baseURI: 'http://h/',
  });
  const denied = await rejection(forbidden.deleteBatch(['s1']));
  assert.equal(denied.code, 'session-delete/forbidden');

  const envelopeError = hook.createTransport({
    fetchImpl: async () => makeResponse({ status: 400, body: { ok: false, error: { code: 'session-delete/bad-request', message: 'too many' } } }),
    baseURI: 'http://h/',
  });
  const invalid = await rejection(envelopeError.deleteBatch(['s1']));
  assert.equal(invalid.code, 'session-delete/bad-request');

  const badJson = hook.createTransport({
    fetchImpl: async () => makeResponse({ body: { ok: true, value: { nope: true } } }),
    baseURI: 'http://h/',
  });
  const malformed = await rejection(badJson.deleteBatch(['s1']));
  assert.equal(malformed.code, 'session-delete/invalid-response');
});

await test('transport: endpoint resolves against document.baseURI when no baseURI is passed', async () => {
  const previous = globalThis.document;
  globalThis.document = { baseURI: 'http://127.0.0.1:18014/' };
  try {
    const captured = captureFetch(() => makeResponse({ body: { ok: true, value: 1 } }));
    const api = hook.createTransport({ fetchImpl: captured.fetchImpl });
    await api.listTrash();
    assert.equal(captured.calls[0].url, 'http://127.0.0.1:18014/api/session-delete');
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

/* ------------------------------------------------------------------ *
 * 4. Hook-free presentational atoms
 * ------------------------------------------------------------------ */

await test('icons: native trash geometry, sizes, currentColor, non-scaling stroke', () => {
  const menuIcon = hook.components.MenuTrashIcon();
  assert.equal(menuIcon.type, 'svg');
  assert.equal(menuIcon.props.width, 14);
  assert.equal(menuIcon.props.height, 14);
  assert.equal(menuIcon.props.viewBox, '0 0 16 16');
  assert.equal(menuIcon.props['aria-hidden'], 'true');
  assert.equal(menuIcon.children.length, 5);
  for (const path of menuIcon.children) {
    assert.equal(path.type, 'path');
    assert.equal(path.props.stroke, 'currentColor');
    assert.equal(path.props.strokeWidth, 1);
    assert.equal(path.props.vectorEffect, 'non-scaling-stroke');
    assert.ok(path.props.d.length > 10);
  }
  assert.ok(menuIcon.children[0].props.d.startsWith('M1.28149 3.88831H14.7187'));
  assert.ok(menuIcon.children[1].props.d.includes('10.5842 2.47962V3.88833'));

  assert.equal(hook.components.SidebarTrashIcon().props.width, 16);
  assert.equal(hook.components.SidebarTrashIcon().props.height, 16);
  assert.equal(hook.components.SidebarTrashIcon({ size: 18 }).props.width, 18);
  assert.equal(hook.components.SidebarTrashIcon({ size: 18 }).props.height, 18);
  assert.equal(hook.components.TrashGlyph({ size: 36 }).props.width, 36);
  assert.equal(hook.components.TrashGlyph().props.width, 16);

  const close = hook.components.CloseIcon();
  assert.equal(close.props.width, 14);
  assert.equal(close.children.length, 2);
  assert.equal(close.children[0].props.d, 'M2.5 2.5L13.5 13.5');

  const warning = hook.components.WarningIcon();
  assert.equal(warning.props.width, 18);
  assert.equal(warning.children.length, 3);
  assert.equal(warning.children[0].props.vectorEffect, 'non-scaling-stroke');

  const check = hook.components.CheckCircleIcon();
  assert.equal(check.props.width, 16);
  assert.equal(check.children[0].type, 'circle');
  assert.equal(check.children[0].props.r, 6.5);
  assert.equal(check.children[1].props.d, 'M4.5 8L7 10.5L11.5 6');
});

await test('SdButton: classes, danger/strong, sizes, disabled, autofocus, aria-label', () => {
  let clicked = 0;
  const button = hook.components.SdButton({
    children: '取消',
    variant: 'outline',
    size: 'md',
    autofocus: true,
    onClick: () => { clicked += 1; },
  });
  assert.equal(button.type, 'button');
  assert.equal(button.props.type, 'button');
  assert.match(button.props.className, /\bdsh-sd-btn\b/);
  assert.match(button.props.className, /\bdsh-sd-btn-md\b/);
  assert.match(button.props.className, /\bdsh-sd-outline\b/);
  assert.equal(button.props['data-modal-autofocus'], '');
  assert.equal(button.props.disabled, false);
  assert.equal(textOf(button), '取消');
  button.props.onClick();
  assert.equal(clicked, 1);

  const danger = hook.components.SdButton({ children: '彻底删除', size: 'sm', danger: true, strong: true });
  assert.match(danger.props.className, /\bdsh-sd-btn-sm\b/);
  assert.match(danger.props.className, /\bdsh-sd-btn-danger\b/);
  assert.match(danger.props.className, /\bdsh-sd-btn-danger-strong\b/);
  assert.equal(danger.props['data-modal-autofocus'], undefined);

  const header = hook.components.SdButton({ children: '清空回收站', size: 'header', danger: true, strong: true, disabled: true, ariaLabel: '清空' });
  assert.match(header.props.className, /\bdsh-sd-btn-header\b/);
  assert.equal(header.props.disabled, true);
  assert.equal(header.props['aria-label'], '清空');

  const ghost = hook.components.SdButton({ children: '全选', variant: 'ghost', size: 'sm' });
  assert.match(ghost.props.className, /\bdsh-sd-ghost\b/);
  assert.ok(!/\bdsh-sd-outline\b/.test(ghost.props.className));
});

await test('ModalChrome: structure, roles, warning tone, autofocus target', () => {
  let closes = 0;
  const footer = [
    hook.components.SdButton({ children: '取消', autofocus: true, onClick: () => {} }),
    hook.components.SdButton({ children: '删除会话', danger: true }),
  ];
  const dialogRef = { current: null };
  const tree = hook.components.ModalChrome({
    dialogRef,
    title: '删除会话',
    description: '“会话”将移入回收站，7 天内可恢复。',
    children: [{ type: 'p', props: {}, children: ['body'] }],
    footer,
    closeLabel: '关闭',
    requestClose: () => { closes += 1; },
  });
  assert.equal(tree.type, 'div');
  assert.equal(tree.props.className, 'dsh-sd-modal-root');
  assert.equal(tree.props.role, 'presentation');
  const mask = findOne(tree, (node) => node.props && node.props.className === 'dsh-sd-mask');
  assert.equal(mask.props['aria-hidden'], 'true');
  mask.props.onClick();
  assert.equal(closes, 1);

  const dialog = findOne(tree, (node) => node.props && node.props.role === 'dialog');
  assert.equal(dialog.props['aria-modal'], 'true');
  assert.equal(dialog.props['aria-label'], '删除会话');
  assert.equal(dialog.props.tabIndex, -1);
  assert.equal(dialog.props.className, 'dsh-sd-dialog');
  assert.equal(dialog.props.ref, dialogRef);
  const close = findOne(dialog, (node) => node.props && node.props.className === 'dsh-sd-close');
  assert.equal(close.props['aria-label'], '关闭');
  close.props.onClick();
  assert.equal(closes, 2);

  assert.ok(findOne(dialog, (node) => node.props && node.props.className === 'dsh-sd-desc'));
  assert.ok(findOne(dialog, (node) => node.props && node.props.className === 'dsh-sd-body'));
  assert.ok(findOne(dialog, (node) => node.props && node.props.className === 'dsh-sd-footer'));
  const cancel = findOne(dialog, (node) => node.type === 'button' && textOf(node) === '取消');
  assert.equal(cancel.props['data-modal-autofocus'], '');
  const h2 = findOne(dialog, (node) => node.type === 'h2');
  assert.equal(textOf(h2), '删除会话');

  // Warning tone + wide + scrollable content + no description/children.
  const warning = hook.components.ModalChrome({
    dialogRef: { current: null },
    title: '彻底删除会话？',
    tone: 'warning',
    wide: true,
    closeLabel: '关闭',
    requestClose: () => {},
    footer: [hook.components.SdButton({ children: '彻底删除', danger: true, strong: true })],
  });
  const warningDialog = findOne(warning, (node) => node.props && node.props.role === 'dialog');
  assert.match(warningDialog.props.className, /\bdsh-sd-warning\b/);
  assert.match(warningDialog.props.className, /\bdsh-sd-dialog-wide\b/);
  assert.equal(warningDialog.props['aria-label'], '彻底删除会话？');
  const warningTitle = findOne(warning, (node) => node.type === 'h2');
  const warningIcon = findOne(warningTitle, (node) => node.type === 'svg');
  assert.equal(warningIcon.props.width, 18);
  assert.equal(warningIcon.props.className, 'dsh-sd-warning-icon');
  assert.equal(textOf(warningTitle), '彻底删除会话？');
  const content = findOne(warningDialog, (node) => node.props && typeof node.props.className === 'string' && node.props.className.includes('dsh-sd-content'));
  assert.match(content.props.className, /\bdsh-sd-dialog-scroll\b/);
  assert.equal(findAll(warning, (node) => node.props && node.props.className === 'dsh-sd-desc').length, 0);
  assert.equal(findAll(warning, (node) => node.props && node.props.className === 'dsh-sd-body').length, 0);

  // ariaLabel override and empty-children handling.
  const custom = hook.components.ModalChrome({
    dialogRef: { current: null },
    title: 'T',
    ariaLabel: 'Aria T',
    description: '',
    children: [],
    footer: [],
    closeLabel: '关闭',
    requestClose: () => {},
  });
  const customDialog = findOne(custom, (node) => node.props && node.props.role === 'dialog');
  assert.equal(customDialog.props['aria-label'], 'Aria T');
  assert.equal(findAll(custom, (node) => node.props && node.props.className === 'dsh-sd-desc').length, 0);
  assert.equal(findAll(custom, (node) => node.props && node.props.className === 'dsh-sd-body').length, 0);
});

await test('ToastView: success/warning icons, inline actions with prefix, hold style', () => {
  let undos = 0;
  let opens = 0;
  const toast = {
    tone: 'success',
    text: '会话已移入回收站，可',
    holdMs: 6000,
    actions: [
      { label: '撤销', onClick: () => { undos += 1; } },
      { label: '打开回收站', prefix: '或', onClick: () => { opens += 1; } },
    ],
  };
  const tree = hook.components.ToastView({ toast });
  assert.equal(tree.type, 'div');
  assert.equal(tree.props.role, 'alert');
  assert.equal(tree.props.className, 'dsh-sd-toast');
  assert.equal(tree.props.style['--dsh-sd-toast-hold'], '6000ms');
  const icon = findOne(tree, (node) => node.props && typeof node.props.className === 'string' && node.props.className.includes('dsh-sd-toast-icon'));
  assert.match(icon.props.className, /dsh-sd-toast-icon-ok/);
  assert.equal(icon.props['aria-hidden'], 'true');
  assert.equal(findOne(icon, (node) => node.type === 'svg').props.width, 16);
  const buttons = findAll(tree, (node) => node.type === 'button');
  assert.deepEqual(buttons.map((button) => textOf(button)), ['撤销', '打开回收站']);
  assert.equal(buttons[0].props.className, 'dsh-sd-toast-action');
  buttons[0].props.onClick();
  buttons[1].props.onClick();
  assert.equal(undos, 1);
  assert.equal(opens, 1);
  const prefix = findAll(tree, (node) => node.props && node.props.className === 'dsh-sd-toast-or');
  assert.equal(prefix.length, 1);
  assert.equal(textOf(prefix[0]), '或');
  // Order inside the text span: text, undo button, "或", open-trash button.
  const textSpan = findOne(tree, (node) => node.props && node.props.className === 'dsh-sd-toast-text');
  const flat = [];
  walk(textSpan, (node) => { if (typeof node === 'string') flat.push(node); });
  assert.deepEqual(flat, ['会话已移入回收站，可', '撤销', '或', '打开回收站']);

  const warning = hook.components.ToastView({ toast: { tone: 'warning', text: '恢复失败，请重试', holdMs: 3000, actions: [] } });
  assert.equal(warning.props.style['--dsh-sd-toast-hold'], '3000ms');
  const warnIcon = findOne(warning, (node) => node.props && typeof node.props.className === 'string' && node.props.className.includes('dsh-sd-toast-icon'));
  assert.ok(!/dsh-sd-toast-icon-ok/.test(warnIcon.props.className));
  assert.equal(findOne(warnIcon, (node) => node.type === 'svg').props.width, 16);
  assert.equal(findAll(warning, (node) => node.type === 'button').length, 0);
  assert.equal(textOf(findOne(warning, (node) => node.props && node.props.className === 'dsh-sd-toast-text')), '恢复失败，请重试');

  const plain = hook.components.ToastView({ toast: { text: '会话已删除' } });
  assert.equal(plain.props.style['--dsh-sd-toast-hold'], '3000ms');
  assert.equal(findAll(plain, (node) => node.props && typeof node.props.className === 'string' && node.props.className.includes('dsh-sd-toast-icon')).length, 0);
});

/* ------------------------------------------------------------------ *
 * 5. apply(ctx): registrations, menus, icons, sidebar, cleanup
 * ------------------------------------------------------------------ */

await test('apply: locale, style injection and cleanup', () => {
  const env = setupClient();
  try {
    const { state, doc } = env;
    assert.equal(state.localeRegistrations.length, 1);
    assert.equal(state.localeRegistrations[0].ns, 'sessionDelete');
    assert.equal(state.localeRegistrations[0].dictionaries.zh, hook.ZH);
    assert.equal(state.localeRegistrations[0].dictionaries.en, hook.EN);
    assert.equal(state.boundNamespace, 'sessionDelete');

    assert.equal(doc.head.children.length, 1);
    const style = doc.head.children[0];
    assert.equal(style.tagName, 'STYLE');
    assert.equal(style.attributes['data-dsh-session-delete'], '');
    assert.equal(style.textContent, hook.CSS);

    const labels = state.effects.slice();
    assert.ok(labels.includes('session-delete: dictionaries'));
    assert.ok(labels.includes('session-delete: styles'));
    assert.ok(labels.includes('session-delete: session menu'));
    assert.ok(labels.includes('session-delete: workspace menu'));
    assert.ok(labels.includes('session-delete: menu icon'));
    assert.ok(labels.includes('session-delete: overlay'));
    assert.ok(labels.includes('session-delete: trash page'));
    assert.ok(labels.includes('session-delete: sidebar panel'));
  } finally {
    env.cleanup();
  }
  // The style element must be removed and every registration disposed after cleanup.
  assert.equal(env.doc.head.children.length, 0);
  assert.equal(env.state.localeDisposed, true);
  for (const menu of env.state.menus) assert.equal(menu.__disposed, true, 'menu disposer for ' + menu.id);
  for (const reg of env.state.registrations) assert.equal(reg.disposed, true, 'slot disposer for ' + reg.options.name);
  assert.equal(env.state.slotInjections.length, 4);
});

await test('sidebar: toolbar selection in flat and collapsed views, range, filters, search and confirmation', () => {
  const { ctx, doc, state } = createFakeCtx();
  const saved = ['document', 'MutationObserver', 'localStorage'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const listeners = {};
  const create = doc.createElement;
  doc.createElement = tag => ({ ...create(tag), dataset: {}, children: [],
    append(...nodes) { this.children.push(...nodes); },
    after(el) { this.nextElementSibling = el; },
    querySelectorAll(tag) { return this.children.filter(n => n.tagName === tag.toUpperCase()); },
  });
  const search = { type:'text', value: '', closest: () => header };
  const slot = { ...doc.createElement('div'), contains: el => el === search };
  const classes=new Set();
  const header = { ...doc.createElement('div'), children: [slot], querySelector: () => search,
    classList:{ add:k=>classes.add(k),remove:k=>classes.delete(k) },
    append(el){this.bar=el;el.parentElement=this;el.remove=()=>{this.bar=null;el.parentElement=null}} };
  const tree = { classList: { toggle() {} } };
  const rows = ['a', 'b', 'c'].map(id => ({
    dataset: { rowKey: 'session:' + id }, getClientRects: () => [1],
    getAttribute: () => String(id === 'a'), setAttribute() {}, querySelector() { return this.firstElementChild.box; },
    firstElementChild: { append(box) { this.box = box; } },
    closest: s => s.includes('treeitem') ? rows.find(r => r.dataset.rowKey === 'session:' + id) : null,
  }));
  let visible = rows, archivedFilter = 'default', groups=[];
  const workspaceRow = id => ({
    dataset:{rowKey:'workspace:'+id}, matches:()=>true,
    querySelector(){return this.box},prepend(el){this.box=el;el.remove=()=>{this.box=null}},
  });
  doc.querySelector = s => s.includes('input[') ? search : s.includes('workspace-header') ? header : s.includes('role=tree]') ? tree : null;
  doc.querySelectorAll = s => s.includes('workspace:')?groups:s==='[data-sd-workspace]'?groups.map(g=>g.box).filter(Boolean):s.includes('treeitem') ? visible : s.includes('role=tree]') ? [tree] : [];
  doc.addEventListener = (name, fn) => { listeners[name] = fn; };
  const byId = { a:{}, b:{}, c:{}, hidden:{}, old:{}, blank:{blank:true}, child:{origin:'subagent'}, side:{origin:'side'} };
  ctx.sessions.list.getSnapshot = () => ({ ids: Object.keys(byId), byId });
  ctx.get = name => name === 'workspaces' ? {
    list: { getSnapshot: () => ({ items:[{workspaceId:'x',sessionIds:['a','hidden','child','old','a']},{workspaceId:'y',sessionIds:['b','blank','side']},{workspaceId:'z',sessionIds:[]}],archivedSessionIds:['old'] }), subscribe: () => () => {} },
    archiveSession: () => assert.fail('unexpected archive'),
  } : undefined;
  const click = (target, modifiers) => listeners.click({ type:'click', target, ...modifiers, preventDefault(){}, stopPropagation(){} });
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable:true, value:{ getItem: () => JSON.stringify({ archivedFilter }) } });
    globalThis.document = doc;
    let onMutation;
    globalThis.MutationObserver = class { constructor(fn){onMutation=fn} observe() {} disconnect() {} };
    mod.apply(ctx);
    const toggle = slot.nextElementSibling;
    const tips=()=>hook.instance.stores.selectionTips.getSnapshot();
    assert.equal(toggle.title, undefined);
    assert.equal(toggle.attributes['aria-label'], '多选会话');
    assert.deepEqual(tips(), [[toggle,'多选会话']]);
    toggle.remove=()=>{slot.nextElementSibling=null};
    const expandSearch=open=>{search.tabIndex=open?0:-1;onMutation([{target:search,addedNodes:[]}])};
    expandSearch(true);
    assert.deepEqual(tips(), []);
    assert.equal(slot.nextElementSibling,null);
    click(rows[0], {ctrlKey:true});
    assert.equal(header.nextElementSibling,undefined);
    expandSearch(false);
    assert.equal(slot.nextElementSibling,toggle);
    toggle.onclick();
    assert.ok(classes.has('dsh-sd-inline-header'));
    assert.equal(header.nextElementSibling,undefined);
    const [all, count, archive, del, cancel, note] = header.bar.children;
    assert.equal(all.type, 'checkbox');
    assert.equal(count.textContent, '已选 0');
    const checkRow = (row, checked, shiftKey = false) => {
      const box = row.firstElementChild.box;
      box.closest = selector => selector.includes('treeitem') ? row : box;
      box.checked = checked;
      click(box, { shiftKey });
      box.onclick({ shiftKey, stopPropagation() {} });
      listeners.input({type:'input',target:box});
      assert.equal(box.checked,checked);
      box.onchange();
      assert.equal(box.checked,checked);
      assert.equal(row.dataset.sdPick,checked?'yes':'no');
    };
    checkRow(rows[0],true);
    assert.equal(count.textContent,'已选 1');
    del.onclick();
    assert.deepEqual(hook.instance.stores.dialog.getSnapshot().request.initialIds,['a']);
    hook.instance.actions.closeDialog();
    checkRow(rows[2],true,true);
    assert.equal(rows[1].firstElementChild.box.checked,true);
    checkRow(rows[2],false,true);
    assert.equal(count.textContent,'已选 0');
    checkRow(rows[1],true);
    checkRow(rows[1],false);
    assert.equal(del.disabled,true);
    cancel.onclick();
    assert.ok(!classes.has('dsh-sd-inline-header'));
    assert.equal(header.bar,null);
    toggle.onclick();expandSearch(true);
    assert.equal(header.bar,null);
    assert.equal(slot.nextElementSibling,null);
    expandSearch(false);
    click(rows[0], {ctrlKey:true});
    assert.equal(all.indeterminate, true);
    click(rows[2], {shiftKey:true});
    assert.equal(count.textContent, '已选 3');
    click(rows[1], {ctrlKey:true});
    assert.equal(count.textContent, '已选 2');
    all.closest=()=>header;
    const check = value => {
      all.checked=value;
      listeners.input({type:'input',target:all});
      assert.equal(all.checked,value,'input must not reset checkbox before change');
      all.onchange();
    };
    check(true);
    assert.equal(count.textContent, '已选 4');
    assert.equal(note.textContent, '含 1 项未展开');
    assert.equal(all.attributes['aria-label'],tips()[1][1]);
    assert.deepEqual(tips().slice(2),[[count,note.textContent],[note,note.textContent]]);
    for (const [el] of tips()) assert.equal(el.title,undefined);
    assert.equal(all.indeterminate, false);
    check(false);
    assert.equal(del.disabled, true);
    visible = [];
    archivedFilter = 'only'; check(true);
    assert.equal(count.textContent, '已选 1');
    assert.equal(archive.disabled, true);
    archivedFilter = 'show'; check(true);
    assert.equal(count.textContent, '已选 5');
    search.value = 'abc'; listeners.input({type:'input', target:search});
    assert.equal(all.disabled, true);
    assert.equal(count.textContent, '已选 0');
    del.onclick();
    assert.equal(hook.instance.stores.dialog.getSnapshot(), null);
    search.value = ''; archivedFilter = 'default'; check(true);
    assert.equal(note.textContent, '含 4 项未展开');
    groups=['x','y','z',''].map(workspaceRow);
    check(false);
    const [x,y,z,other]=groups.map(g=>g.box);
    assert.equal(z.disabled,true);
    const change=(el,value)=>{el.checked=value;el.onchange()};
    change(x,true);assert.equal(count.textContent,'已选 2');
    change(y,true);assert.equal(count.textContent,'已选 3');
    change(x,false);assert.equal(count.textContent,'已选 1');assert.equal(y.checked,true);
    visible=rows;click(rows[0]);assert.equal(x.indeterminate,true);
    change(x,true);assert.equal(x.indeterminate,false);assert.equal(x.checked,true);
    change(other,true);assert.equal(all.checked,true);
    change(y,false);assert.equal(count.textContent,'已选 3');
    del.onclick();
    const dialog = hook.instance.stores.dialog.getSnapshot();
    assert.equal(dialog.type, 'batch');
    assert.deepEqual(dialog.request.initialIds, ['a','hidden','c']);
  } finally {
    for (const item of state.cleanups.slice().reverse()) item.disposer();
    for (const [k, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, k, descriptor);
      else delete globalThis[k];
    }
  }
});

await test('apply: slot registrations (icon, overlay, main, sidebar.panellist)', () => {
  const env = setupClient();
  try {
    const { state } = env;
    assert.deepEqual(state.slotInjections, ['contextMenu.icon', 'shell.overlay', 'main', 'sidebar.panellist']);

    const icon = getRegistration(state, 'contextMenu.icon');
    assert.equal(icon.options.key, 'sessionDelete.trash');
    assert.equal(icon.component, hook.components.MenuTrashIcon);
    assert.equal(icon.options.locale, undefined);

    const overlay = getRegistration(state, 'shell.overlay');
    assert.equal(overlay.options.id, 'session-delete.overlay');
    assert.equal(overlay.options.order, 40);
    assert.equal(overlay.options.locale, 'sessionDelete');
    assert.equal(typeof overlay.component, 'function');

    const main = getRegistration(state, 'main');
    assert.equal(main.options.key, 'session-delete');
    assert.equal(main.options.locale, 'sessionDelete');
    assert.equal(typeof main.component, 'function');

    const sidebar = getRegistration(state, 'sidebar.panellist');
    assert.equal(sidebar.options.id, 'session-delete');
    assert.equal(sidebar.options.order, 30);
    assert.equal(sidebar.options.locale, 'sessionDelete');
    assert.equal(sidebar.component, hook.components.SidebarTrashIcon);
    assert.equal(typeof sidebar.options.label, 'function');
    assert.equal(sidebar.options.label(), '回收站');
    state.lang = 'en';
    assert.equal(sidebar.options.label(), 'Recycle bin');
  } finally {
    env.cleanup();
  }
});

await test('apply: session menu resolve, action shape, current flag, permission hide, run only opens dialog', () => {
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('menu run must not fetch'); };
  const env = setupClient({ currentSessions: ['s1'] });
  try {
    const { state, instance, doc } = env;
    const menu = getMenu(state, 'session-delete.delete');
    assert.equal(menu.target, 'session');
    assert.equal(menu.order, 700);
    assert.equal(typeof menu.observe, 'function');
    assert.equal(typeof menu.resolve, 'function');

    const observed = menu.observe({ sessionId: 's1', displayTitle: '会话一' });
    assert.equal(observed[0], env.ctx.locale);
    assert.equal(observed.length, 2);
    assert.equal(state.permissionCalls[0].kind, 'session');
    assert.equal(state.permissionCalls[0].id, 's1');
    assert.equal(state.permissionCalls[0].action, 'workspace/archiveSession');

    const actions = menu.resolve({ sessionId: 's1', displayTitle: '会话一' });
    assert.equal(actions.length, 1);
    const action = actions[0];
    assert.equal(action.id, 'delete');
    assert.equal(action.label, '删除会话');
    assert.deepEqual(action.icon, { key: 'sessionDelete.trash' });
    assert.equal(action.danger, true);
    assert.equal(action.separatorBefore, true);
    assert.equal(action.afterContent, true);
    assert.equal(typeof action.run, 'function');
    assert.equal(fetchCalls, 0);
    assert.equal(instance.stores.dialog.getSnapshot(), null);

    // run only opens the dialog; it must not fetch.
    const trigger = { tagName: 'BUTTON', isConnected: true, focus() {} };
    doc.activeElement = trigger;
    action.run();
    const dialog = instance.stores.dialog.getSnapshot();
    assert.ok(dialog);
    assert.equal(dialog.type, 'delete');
    assert.equal(dialog.request.sessionId, 's1');
    assert.equal(dialog.request.displayTitle, '会话一');
    assert.equal(dialog.request.isCurrent, true);
    assert.equal(dialog.request.trigger, trigger);
    assert.equal(fetchCalls, 0);

    // Nested { kind, value } target wrapper is accepted too.
    const nested = menu.resolve({ kind: 'session', value: { sessionId: 's2', displayTitle: '会话二' } });
    assert.equal(nested.length, 1);
    assert.equal(nested[0].label, '删除会话');
    // Missing displayTitle falls back to the session id.
    const noTitle = menu.resolve({ sessionId: 's2' });
    noTitle[0].run();
    assert.equal(instance.stores.dialog.getSnapshot().request.displayTitle, 's2');
    assert.equal(instance.stores.dialog.getSnapshot().request.isCurrent, false);

    // Permission denial hides the item (no fetch, no dialog).
    state.permissionAllowed = false;
    assert.deepEqual(menu.resolve({ sessionId: 's1', displayTitle: '会话一' }), []);
    const observedDenied = menu.observe({ sessionId: 's1', displayTitle: '会话一' });
    assert.equal(observedDenied[0], env.ctx.locale);
    assert.equal(observedDenied.length, 2);
    state.permissionAllowed = true;

    // A target without a sessionId yields nothing.
    assert.deepEqual(menu.resolve({}), []);
    // Missing remoteAccess service is treated as allowed.
    state.remoteAccessPresent = false;
    const withoutAccess = menu.resolve({ sessionId: 's2' });
    assert.equal(withoutAccess.length, 1);
    assert.equal(menu.observe({ sessionId: 's2' }).length, 1);
    assert.equal(fetchCalls, 0);
  } finally {
    env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
});

await test('apply: workspace menu resolve and run', () => {
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('workspace menu run must not fetch'); };
  const env = setupClient();
  try {
    const { state, instance, doc } = env;
    const menu = getMenu(state, 'session-delete.workspace-cleanup');
    assert.equal(menu.target, 'workspace');
    assert.equal(menu.order, 400);
    assert.deepEqual(menu.observe(), [env.ctx.locale]);

    const actions = menu.resolve({ workspaceId: 'w1', path: 'C:/proj', displayTitle: '项目' });
    assert.equal(actions.length, 1);
    const action = actions[0];
    assert.equal(action.id, 'cleanup');
    assert.equal(action.label, '清理本工作区会话…');
    assert.deepEqual(action.icon, { key: 'sessionDelete.trash' });
    assert.equal(action.danger, true);
    assert.equal(action.separatorBefore, true);
    assert.equal(action.afterContent, undefined);
    assert.equal(fetchCalls, 0);

    const trigger = { tagName: 'BUTTON', isConnected: true, focus() {} };
    doc.activeElement = trigger;
    action.run();
    const dialog = instance.stores.dialog.getSnapshot();
    assert.ok(dialog);
    assert.equal(dialog.type, 'batch');
    assert.equal(dialog.request.workspaceId, 'w1');
    assert.equal(dialog.request.workspaceTitle, '项目');
    assert.equal(dialog.request.path, 'C:/proj');
    assert.equal(dialog.request.trigger, trigger);
    assert.equal(fetchCalls, 0);

    // English label follows the bound locale.
    state.lang = 'en';
    assert.equal(menu.resolve({ workspaceId: 'w1', displayTitle: 'Project' })[0].label, 'Clean up sessions in this workspace…');
    // A target without a workspaceId yields nothing.
    assert.deepEqual(menu.resolve({ path: 'C:/proj' }), []);
  } finally {
    env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
});

/* ------------------------------------------------------------------ *
 * 6. apply(ctx): dialog store, toast, undo, navigation (test seam)
 * ------------------------------------------------------------------ */

await test('dialog open/close actions and current-session detection', () => {
  const env = setupClient({ currentSessions: ['s1'] });
  try {
    const { instance, state } = env;
    const { dialog } = instance.stores;
    assert.equal(instance.actions.isCurrentSession('s1'), true);
    assert.equal(instance.actions.isCurrentSession('s2'), false);
    assert.equal(instance.actions.isCurrentSession(''), false);
    assert.deepEqual(instance.actions.collectSessionTitles(), { s1: '会话一', s2: '会话二' });

    instance.openDeleteDialog({ sessionId: 's1', displayTitle: '会话一' });
    const first = dialog.getSnapshot();
    assert.equal(first.type, 'delete');
    assert.equal(first.request.isCurrent, true);

    instance.openBatchDialog({ workspaceId: 'w1', workspaceTitle: '项目', path: 'C:/p' });
    const second = dialog.getSnapshot();
    assert.equal(second.type, 'batch');
    assert.ok(second.seq > first.seq);

    // A stale close must not dismiss the newer dialog.
    instance.actions.closeDialog(first.seq);
    assert.equal(dialog.getSnapshot().seq, second.seq);
    instance.actions.closeDialog(second.seq);
    assert.equal(dialog.getSnapshot(), null);

    const batch = { batchId: 'b1', title: '旧实验记录', sessionCount: 1 };
    instance.openPurgeDialog({ batch });
    assert.equal(dialog.getSnapshot().type, 'purge');
    assert.equal(dialog.getSnapshot().request.batch, batch);
    instance.openEmptyDialog({ count: 3 });
    assert.equal(dialog.getSnapshot().type, 'empty');
    assert.equal(dialog.getSnapshot().request.count, 3);
    instance.actions.closeDialog();
    assert.equal(dialog.getSnapshot(), null);

    // Invalid opens are ignored.
    instance.openDeleteDialog({ sessionId: '' });
    instance.openBatchDialog({});
    instance.openPurgeDialog({});
    assert.equal(dialog.getSnapshot(), null);
    assert.equal(state.selectedPanels.length, 0);
  } finally {
    env.cleanup();
  }
});

await test('undo toast: copy, hold, two actions, open-trash action', () => {
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('open-trash must not fetch'); };
  const env = setupClient();
  try {
    const { instance, state } = env;
    const { toast } = instance.stores;
    const seq = instance.actions.showUndoToast({ batchIds: ['b1'], stopped: false });
    assert.equal(typeof seq, 'number');
    const shown = toast.getSnapshot();
    assert.equal(shown.tone, 'success');
    assert.equal(shown.holdMs, 6000);
    assert.equal(shown.text, '会话已移入回收站，可');
    assert.equal(shown.actions.length, 2);
    assert.equal(shown.actions[0].label, '撤销');
    assert.equal(shown.actions[0].prefix, undefined);
    assert.equal(shown.actions[1].label, '打开回收站');
    assert.equal(shown.actions[1].prefix, '或');

    // "打开回收站": dismiss + selectPanel('session-delete'), no request.
    shown.actions[1].onClick();
    assert.equal(toast.getSnapshot(), null);
    assert.deepEqual(state.selectedPanels, ['session-delete']);
    assert.equal(fetchCalls, 0);

    // Running-session wording.
    state.lang = 'en';
    instance.actions.showUndoToast({ batchIds: ['b1'], stopped: true });
    assert.equal(toast.getSnapshot().text, 'Session stopped and moved to the recycle bin. You can ');
    assert.equal(toast.getSnapshot().actions[1].prefix, 'or');
    instance.actions.dismissToast();
    assert.equal(toast.getSnapshot(), null);

    // Empty batch list shows no toast.
    assert.equal(instance.actions.showUndoToast({ batchIds: [], stopped: false }), null);
    assert.equal(toast.getSnapshot(), null);
  } finally {
    env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
});

await test('undo: restore success refreshes sessions and shows "restored" toast', async () => {
  const previousFetch = globalThis.fetch;
  const captured = captureFetch(() => makeResponse({ body: { ok: true, value: { batchId: 'b1', restored: ['s1'] } } }));
  globalThis.fetch = captured.fetchImpl;
  const env = setupClient();
  try {
    const { instance, state } = env;
    const { toast, trashRevision } = instance.stores;
    instance.actions.showUndoToast({ batchIds: ['b1'], stopped: false });
    const before = trashRevision.getSnapshot();
    await instance.actions.undoBatches(['b1']);
    assert.equal(captured.calls.length, 1);
    assert.deepEqual(captured.calls[0].body, { op: 'restore', batchId: 'b1' });
    const after = toast.getSnapshot();
    assert.equal(after.tone, 'success');
    assert.equal(after.text, '会话已恢复');
    assert.equal(after.actions.length, 0);
    assert.equal(after.holdMs, 3000);
    assert.equal(state.refreshCalls, 1);
    assert.equal(trashRevision.getSnapshot(), before + 1);
    assert.deepEqual(state.selectedPanels, []);
  } finally {
    env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
});

await test('undo: restore warning (workspace missing) shows the unattached workspace warning', async () => {
  const previousFetch = globalThis.fetch;
  const captured = captureFetch(() => makeResponse({
    body: {
      ok: true,
      value: {
        batchId: 'b1',
        restored: ['s1'],
        workspaceRestored: false,
        warnings: [{ code: 'session-delete/workspace-missing' }],
      },
    },
  }));
  globalThis.fetch = captured.fetchImpl;
  const env = setupClient();
  try {
    const { instance } = env;
    const { toast } = instance.stores;
    instance.actions.showUndoToast({ batchIds: ['b1'], stopped: false });
    await instance.actions.undoBatches(['b1']);
    const snapshot = toast.getSnapshot();
    assert.equal(snapshot.tone, 'warning');
    assert.equal(snapshot.text, '会话已恢复，但未能重新挂回原工作区（已放入未分组）');
    assert.equal(snapshot.actions.length, 0);
    assert.equal(snapshot.holdMs, 3000);
  } finally {
    env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
});

await test('undo: failure shows warning toast; multiple batches are restored one by one', async () => {
  const previousFetch = globalThis.fetch;
  let mode = 'fail';
  const captured = captureFetch((call) => {
    if (mode === 'fail') {
      return makeResponse({ body: { ok: false, error: { code: 'session-delete/restore-conflict', message: 'conflict' } } });
    }
    if (call.body.batchId === 'b1') return makeResponse({ body: { ok: true, value: { batchId: 'b1', restored: ['s1'] } } });
    return makeResponse({ body: { ok: false, error: { code: 'session-delete/restore-not-found', message: 'gone' } } });
  });
  globalThis.fetch = captured.fetchImpl;
  const env = setupClient();
  try {
    const { instance, state } = env;
    const { toast } = instance.stores;
    instance.actions.showUndoToast({ batchIds: ['b1'], stopped: false });
    await instance.actions.undoBatches(['b1']);
    assert.equal(toast.getSnapshot().tone, 'warning');
    assert.equal(toast.getSnapshot().text, '恢复失败，请重试');
    assert.equal(state.refreshCalls, 1);

    mode = 'mixed';
    await instance.actions.undoBatches(['b1', 'b2']);
    assert.equal(captured.calls.length, 3);
    assert.deepEqual(captured.calls.map((call) => call.body), [
      { op: 'restore', batchId: 'b1' },
      { op: 'restore', batchId: 'b1' },
      { op: 'restore', batchId: 'b2' },
    ]);
    assert.equal(toast.getSnapshot().tone, 'warning');
    assert.equal(toast.getSnapshot().text, '恢复失败，请重试');
    assert.equal(state.refreshCalls, 2);
    // Concurrent undo clicks are ignored while one is in flight.
    const pending = instance.actions.undoBatches(['b1']);
    const second = instance.actions.undoBatches(['b1']);
    await Promise.all([pending, second]);
    assert.equal(captured.calls.length, 4);
  } finally {
    env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
});

await test('navigation: startSession success, sync throw fallback, rejected promise fallback', async () => {
  const ok = setupClient();
  try {
    ok.instance.actions.navigateAway();
    assert.equal(ok.state.startSessionCalls, 1);
    assert.deepEqual(ok.state.selectedPanels, []);
  } finally { ok.cleanup(); }

  const throwing = setupClient({ startSessionThrows: true });
  try {
    throwing.instance.actions.navigateAway();
    assert.equal(throwing.state.startSessionCalls, 1);
    assert.deepEqual(throwing.state.selectedPanels, [null]);
  } finally { throwing.cleanup(); }

  const rejecting = setupClient({ startSessionRejects: true });
  try {
    rejecting.instance.actions.navigateAway();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(rejecting.state.startSessionCalls, 1);
    assert.deepEqual(rejecting.state.selectedPanels, [null]);
  } finally { rejecting.cleanup(); }
});

await test('refresh failure is swallowed; openTrash dismisses toast and selects panel', async () => {
  const env = setupClient({ refreshFails: true });
  try {
    const { instance, state } = env;
    await instance.actions.refreshSessions();
    assert.equal(state.refreshCalls, 1);
    instance.actions.showToast({ tone: 'success', text: '会话已恢复', holdMs: 3000 });
    assert.ok(instance.stores.toast.getSnapshot());
    instance.actions.openTrash();
    assert.equal(instance.stores.toast.getSnapshot(), null);
    assert.deepEqual(state.selectedPanels, ['session-delete']);
  } finally {
    env.cleanup();
  }
});

await test('toast timer: hold + 1s fade, replacement clears the previous timer, cleanup clears pending', () => {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let nextId = 1;
  const timers = new Map();
  const cleared = [];
  globalThis.setTimeout = (fn, ms) => {
    const id = nextId;
    nextId += 1;
    timers.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    cleared.push(id);
    timers.delete(id);
  };
  let env = null;
  try {
    env = setupClient();
    const { instance } = env;
    const { toast } = instance.stores;
    const seq = instance.actions.showToast({ tone: 'success', text: '会话已恢复', holdMs: 3000 });
    assert.equal(typeof seq, 'number');
    assert.equal(timers.size, 1);
    const first = Array.from(timers.entries())[0];
    assert.equal(first[1].ms, 3000 + 1000);
    // Firing the timer dismisses the matching toast (and the fired timer is no longer pending).
    const fire = (entry) => { timers.delete(entry[0]); entry[1].fn(); };
    fire(first);
    assert.equal(timers.size, 0);
    assert.equal(toast.getSnapshot(), null);

    // A newer toast clears the older timer; a stale timer firing does not clear the newer toast.
    instance.actions.showToast({ tone: 'success', text: 'A', holdMs: 3000 });
    const timerA = Array.from(timers.entries())[0];
    instance.actions.showToast({ tone: 'success', text: 'B', holdMs: 6000 });
    assert.equal(cleared.length, 1);
    assert.equal(timers.size, 1);
    assert.equal(timers.get(timerA[0] + 1).ms, 7000);
    // Simulate the already-cleared A timer firing anyway (a host timer that raced its clear).
    timerA[1].fn();
    assert.equal(toast.getSnapshot().text, 'B');
    assert.equal(timers.size, 1);
    instance.actions.dismissToast();
    assert.equal(toast.getSnapshot(), null);
    assert.equal(timers.size, 0);
    // Newest toast then cleanup clears the still-pending timer.
    instance.actions.showToast({ tone: 'success', text: 'C', holdMs: 3000 });
    assert.equal(timers.size, 1);
  } finally {
    if (env) env.cleanup();
    const pending = timers.size;
    assert.equal(pending, 0, 'cleanup must clear the pending toast timer');
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

/* ------------------------------------------------------------------ *
 * 7. Tiny hooks renderer — mounts the real components end to end
 *    (Overlay + TrashPage + aria/focus/timers) against a fake DOM.
 * ------------------------------------------------------------------ */

function selectorMatches(node, selector) {
  return selector.split(',').some((raw) => {
    const part = raw.trim();
    if (part === '') return false;
    if (part === 'button:not(:disabled)') return node.tagName === 'BUTTON' && node.props.disabled !== true;
    if (part === 'input:not(:disabled)') return node.tagName === 'INPUT' && node.props.disabled !== true;
    if (part === 'textarea:not(:disabled)') return node.tagName === 'TEXTAREA' && node.props.disabled !== true;
    if (part === 'select:not(:disabled)') return node.tagName === 'SELECT' && node.props.disabled !== true;
    if (part === 'a[href]') return node.tagName === 'A' && node.props.href !== undefined;
    if (part === '[tabindex]:not([tabindex="-1"])') return node.props.tabIndex !== undefined && String(node.props.tabIndex) !== '-1';
    if (part === '[inert]') return node.props.inert !== undefined;
    if (part === '[hidden]') return node.props.hidden !== undefined;
    if (part === '[data-modal-autofocus]') return node.props['data-modal-autofocus'] !== undefined;
    if (part === '[data-menu-popup]') return node.props['data-menu-popup'] !== undefined;
    if (part === '[data-dsh-sd-toast]') return node.props['data-dsh-sd-toast'] !== undefined;
    if (part === '[role="menu"]') return node.props.role === 'menu';
    if (part === '[role="dialog"][aria-modal="true"]') return node.props.role === 'dialog' && node.props['aria-modal'] === 'true';
    if (part === '[role="treeitem"]') return node.props.role === 'treeitem';
    if (part === '[role="treeitem"][aria-selected="true"]') return node.props.role === 'treeitem' && node.props['aria-selected'] === 'true';
    const attr = /^\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/.exec(part);
    if (attr) return attr[2] === undefined ? node.props[attr[1]] !== undefined : String(node.props[attr[1]]) === attr[2];
    if (part.startsWith('.')) return String(node.props.className || '').split(/\s+/).includes(part.slice(1));
    if (/^[a-zA-Z]+$/.test(part)) return node.tagName === part.toUpperCase();
    return false;
  });
}

function createRenderDocument() {
  const listeners = new Map();
  const doc = {
    baseURI: 'http://127.0.0.1:18014/',
    activeElement: null,
    body: null,
    head: {
      children: [],
      appendChild(el) { this.children.push(el); el.parentNode = this; return el; },
      removeChild(el) { const i = this.children.indexOf(el); if (i >= 0) this.children.splice(i, 1); el.parentNode = null; return el; },
    },
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        attributes: {},
        textContent: '',
        parentNode: null,
        setAttribute(key, value) { this.attributes[key] = String(value); },
        remove() { if (this.parentNode && this.parentNode.removeChild) this.parentNode.removeChild(this); },
      };
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    dispatch(type, event) {
      for (const fn of Array.from(listeners.get(type) || [])) fn(event);
      return event;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const body = {
    nodeType: 'element',
    tagName: 'BODY',
    props: {},
    children: [],
    parentNode: null,
    isConnected: true,
    focus() { doc.activeElement = body; },
    contains(node) { return node === body; },
    closest() { return null; },
  };
  doc.body = body;
  doc.activeElement = body;
  return doc;
}

function createRenderer(rootFactory, doc) {
  const runtime = { instances: new Map(), seen: new Set(), order: [], dirty: false, errors: [], portals: [], root: null, hostByPath: new Map(), hostNodes: new Map(), seenHosts: new Set() };

  function createHost(tagName, props, parent) {
    const node = {
      nodeType: 'element',
      tagName: String(tagName).toUpperCase(),
      props: props || {},
      children: [],
      parentNode: parent || null,
      isConnected: true,
      attributes: {},
      focus() { doc.activeElement = node; },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest(selector) {
        let cur = node;
        while (cur && cur.nodeType === 'element') {
          if (selectorMatches(cur, selector)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(selector) { return node.querySelectorAll(selector)[0] || null; },
      querySelectorAll(selector) {
        const out = [];
        const visit = (current) => {
          for (const child of current.children) {
            if (child.nodeType !== 'element') continue;
            if (selectorMatches(child, selector)) out.push(child);
            visit(child);
          }
        };
        visit(node);
        return out;
      },
      setAttribute(name, value) { node.attributes[name] = String(value); },
      addEventListener() {},
      removeEventListener() {},
    };
    return node;
  }

  function frameFor(instance) {
    return {
      hookIndex: 0,
      state(initial) {
        const index = this.hookIndex;
        this.hookIndex += 1;
        const hooks = instance.hooks;
        let hook = hooks[index];
        if (!hook) {
          hook = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
          hooks[index] = hook;
        }
        return [hook.value, (next) => {
          const value = typeof next === 'function' ? next(hook.value) : next;
          if (Object.is(value, hook.value)) return;
          hook.value = value;
          runtime.dirty = true;
        }];
      },
      ref(initial) {
        const index = this.hookIndex;
        this.hookIndex += 1;
        let hook = instance.hooks[index];
        if (!hook) {
          hook = { kind: 'ref', current: initial };
          instance.hooks[index] = hook;
        }
        return hook;
      },
      effect(fn, deps) {
        const index = this.hookIndex;
        this.hookIndex += 1;
        let hook = instance.hooks[index];
        if (!hook) {
          hook = { kind: 'effect', ran: false, cleanup: undefined };
          instance.hooks[index] = hook;
        }
        hook.fn = fn;
        hook.deps = deps;
      },
    };
  }

  function renderNode(node, path, parent) {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (typeof node === 'string' || typeof node === 'number') return { nodeType: 'text', text: String(node), parentNode: parent || null };
    if (Array.isArray(node)) {
      const out = [];
      node.forEach((child, index) => {
        const key = child && typeof child === 'object' && child.props && child.props.key !== undefined
          ? ':' + String(child.props.key) : '';
        const rendered = renderNode(child, path + '/' + index + key, parent);
        if (rendered !== null) out.push(rendered);
      });
      return out;
    }
    if (node.__portal) {
      runtime.portals.push(node.container);
      return renderNode(node.node, path + '/portal', node.container || parent);
    }
    if (node.type === reactMock.Fragment) return renderNode(node.children, path + '/f', parent);
    if (typeof node.type === 'function') {
      let instance = runtime.instances.get(path);
      if (!instance) {
        instance = { hooks: [] };
        runtime.instances.set(path, instance);
      }
      runtime.seen.add(path);
      runtime.order.push(path);
      const previous = activeRuntime;
      activeRuntime = frameFor(instance);
      let output;
      try {
        // React passes element children through `props.children`; mirror that for function components.
        const childList = node.children || [];
        const componentProps = Object.assign({}, node.props || {});
        if (childList.length > 0) componentProps.children = childList.length === 1 ? childList[0] : childList;
        output = node.type(componentProps);
      } finally {
        activeRuntime = previous;
      }
      return renderNode(output, path + '/o', parent);
    }
    if (typeof node.type === 'string') {
      // Reuse the same host object for a stable path, the way React reuses DOM nodes across renders.
      // Modal focus ownership and refs depend on that identity.
      let host = runtime.hostNodes.get(path);
      if (host === undefined) {
        host = createHost(node.type, node.props, parent);
        runtime.hostNodes.set(path, host);
      } else {
        host.props = node.props || {};
        host.parentNode = parent || null;
        host.children = [];
      }
      host.__path = path;
      runtime.seenHosts.add(path);
      runtime.hostByPath.set(path, host);
      if (node.props && node.props.ref) {
        if (typeof node.props.ref === 'function') node.props.ref(host);
        else node.props.ref.current = host;
      }
      const children = renderNode(node.children, path + '/c', host);
      host.children = children === null ? [] : (Array.isArray(children) ? children : [children]);
      for (const child of host.children) child.parentNode = host;
      return host;
    }
    return null;
  }

  function sameDeps(a, b) {
    if (a === undefined || b === undefined) return false;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }

  function runEffects() {
    for (const [path, instance] of Array.from(runtime.instances.entries())) {
      if (runtime.seen.has(path)) continue;
      for (const hook of instance.hooks) {
        if (hook && hook.kind === 'effect' && typeof hook.cleanup === 'function') {
          try { hook.cleanup(); } catch (error) { runtime.errors.push(error); }
        }
      }
      runtime.instances.delete(path);
    }
    for (const path of runtime.order) {
      const instance = runtime.instances.get(path);
      if (!instance) continue;
      for (const hook of instance.hooks) {
        if (!hook || hook.kind !== 'effect') continue;
        if (hook.ran && sameDeps(hook.prevDeps, hook.deps)) continue;
        hook.ran = true;
        hook.prevDeps = hook.deps;
        if (typeof hook.cleanup === 'function') {
          try { hook.cleanup(); } catch (error) { runtime.errors.push(error); }
          hook.cleanup = undefined;
        }
        try {
          const cleanup = hook.fn();
          hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        } catch (error) {
          runtime.errors.push(error);
        }
      }
    }
  }

  function render() {
    let guard = 0;
    runtime.errors = [];
    do {
      // Real React keeps DOM nodes across re-renders; carry focus over by stable path so
      // focus assertions and the modal layer observe the same element identity.
      const previousActive = doc.activeElement;
      const previousPath = previousActive && previousActive.__path;
      runtime.dirty = false;
      runtime.seen = new Set();
      runtime.order = [];
      runtime.hostByPath = new Map();
      runtime.seenHosts = new Set();
      activeRuntime = null;
      runtime.root = renderNode(rootFactory(), 'root', null);
      for (const [path, host] of Array.from(runtime.hostNodes.entries())) {
        if (runtime.seenHosts.has(path)) continue;
        host.isConnected = false;
        runtime.hostNodes.delete(path);
      }
      if (previousPath) {
        const next = runtime.hostByPath.get(previousPath);
        doc.activeElement = next || doc.body;
      }
      runEffects();
      guard += 1;
    } while (runtime.dirty && guard < 20);
    if (runtime.errors.length > 0) throw runtime.errors[0];
    return runtime.root;
  }

  async function flush() {
    for (let i = 0; i < 12; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (runtime.dirty) render();
    }
    if (runtime.dirty) render();
    if (runtime.errors.length > 0) throw runtime.errors[0];
    return runtime.root;
  }

  function unmount() {
    for (const instance of runtime.instances.values()) {
      for (const hook of instance.hooks) {
        if (hook && hook.kind === 'effect' && typeof hook.cleanup === 'function') {
          try { hook.cleanup(); } catch (error) { runtime.errors.push(error); }
        }
      }
    }
    runtime.instances.clear();
    for (const host of runtime.hostNodes.values()) host.isConnected = false;
    runtime.hostNodes.clear();
    runtime.seen = new Set();
    runtime.order = [];
    activeRuntime = null;
    if (runtime.errors.length > 0) throw runtime.errors[0];
  }

  return { render, flush, unmount, runtime, get root() { return runtime.root; } };
}

function hostAll(root, predicate) {
  const out = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) { for (const item of node) visit(item); return; }
    if (node.nodeType !== 'element') return;
    if (predicate(node)) out.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return out;
}

function hostOne(root, predicate, label) {
  const list = hostAll(root, predicate);
  if (list.length !== 1) throw new Error('expected exactly one host' + (label ? ' (' + label + ')' : '') + ', got ' + list.length);
  return list[0];
}

function hostText(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(hostText).join('');
  if (node.nodeType === 'text') return node.text;
  return node.children.map(hostText).join('');
}

function clickNode(node) {
  if (node.props.disabled === true) throw new Error('cannot click a disabled control: ' + hostText(node));
  if (typeof node.props.onClick !== 'function') throw new Error('control has no onClick: ' + hostText(node));
  node.props.onClick({ target: node, currentTarget: node, preventDefault() {}, stopPropagation() {} });
}

function clickText(root, tag, text, within) {
  const hits = hostAll(within || root, (node) => node.tagName === tag && hostText(node) === text);
  if (hits.length === 0) throw new Error('no ' + tag + ' with text "' + text + '"');
  clickNode(hits[0]);
  return hits[0];
}

function toggleCheckbox(node) {
  if (node.props.disabled === true) throw new Error('checkbox is disabled');
  if (typeof node.props.onChange !== 'function') throw new Error('checkbox has no onChange');
  node.props.onChange({ target: node, currentTarget: node });
}

function pressKey(doc, key, options = {}) {
  const event = {
    key,
    shiftKey: options.shiftKey === true,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    target: doc.activeElement,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
  };
  return doc.dispatch('keydown', event);
}

function setupRenderEnv(options = {}) {
  const doc = createRenderDocument();
  const env = setupClient({ ...options, document: doc });
  const overlay = getRegistration(env.state, 'shell.overlay').component;
  const trash = getRegistration(env.state, 'main').component;
  function Root() {
    return reactMock.createElement(reactMock.Fragment, null,
      reactMock.createElement(overlay, { t: options.t || tZh }),
      reactMock.createElement(trash, { t: options.t || tZh }));
  }
  const renderer = createRenderer(Root, doc);
  return { env, doc, overlay, trash, renderer };
}

const DAY = 86400000;

function trashBatch(overrides = {}) {
  return {
    batchId: 'b1',
    title: '会话回收站设计',
    workspaceId: 'w1',
    workspaceTitle: 'dsh_design',
    deletedAt: new Date(2026, 11, 16, 12, 30).getTime(),
    expiresAt: Date.now() + 5.5 * DAY,
    retentionDays: 7,
    sessionCount: 2,
    subagentCount: 1,
    bytes: 2048,
    invalid: false,
    warnings: [],
    ...overrides,
  };
}

await test('render: trash page loading skeleton → list → restore → toast → reload', async () => {
  const previousFetch = globalThis.fetch;
  const batch = trashBatch();
  let trashed = true;
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') {
      return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: trashed ? 1 : 0, batches: trashed ? [batch] : [] } } });
    }
    if (call.body.op === 'restore') {
      trashed = false;
      return makeResponse({ body: { ok: true, value: { batchId: 'b1', restored: ['s1'], workspaceRestored: true, archived: false, pinned: false, scheduleNotRestored: 0, warnings: [] } } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv();
  try {
    r.renderer.render();
    let text = hostText(r.renderer.root);
    assert.ok(text.includes('回收站'));
    assert.ok(text.includes('已删除的会话会在这里保留 7 天'));
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'status' && n.props['aria-label'] === '正在读取回收站…').length, 1);
    assert.ok(!text.includes('会话回收站设计'));

    await r.renderer.flush();
    text = hostText(r.renderer.root);
    assert.ok(text.includes('会话回收站设计'));
    assert.ok(text.includes('2 个会话'));
    assert.ok(text.includes('原工作区 dsh_design'));
    assert.ok(text.includes('含 1 个子智能体会话'));
    assert.ok(text.includes('恢复'));
    assert.ok(text.includes('彻底删除'));
    assert.ok(text.includes('彻底删除或清空后不可恢复'));
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);

    clickText(r.renderer.root, 'BUTTON', '恢复', hostOne(r.renderer.root, (n) => n.tagName === 'LI' && hostText(n).includes('会话回收站设计'), 'trash row'));
    await r.renderer.flush();
    const restore = captured.calls.find((call) => call.body.op === 'restore');
    assert.deepEqual(restore.body, { op: 'restore', batchId: 'b1' });
    assert.equal(r.env.state.refreshCalls, 1);
    text = hostText(r.renderer.root);
    assert.ok(text.includes('回收站为空'));
    assert.ok(text.includes('会话已恢复'));
    const toast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'toast');
    assert.ok(hostText(toast).includes('会话已恢复'));
    assert.equal(captured.calls.filter((call) => call.body.op === 'listTrash').length, 2);
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: empty state, clear button disabled, 返回会话; clear dialog flow', async () => {
  const previousFetch = globalThis.fetch;
  let batches = [];
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: batches.length, batches } } });
    if (call.body.op === 'empty') {
      const count = batches.reduce((sum, batch) => sum + batch.sessionCount, 0);
      batches = [];
      return makeResponse({ body: { ok: true, value: { purgedBatches: 1, purgedSessions: count, freedBytes: 0, failed: [], warnings: [] } } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv();
  try {
    r.renderer.render();
    await r.renderer.flush();
    let text = hostText(r.renderer.root);
    assert.ok(text.includes('回收站为空'));
    assert.ok(text.includes('在会话菜单里选择“删除会话”后'));
    const clearEmpty = hostOne(r.renderer.root, (n) => n.tagName === 'BUTTON' && hostText(n) === '清空回收站', 'clear button');
    assert.equal(clearEmpty.props.disabled, true);

    clickText(r.renderer.root, 'BUTTON', '返回会话');
    assert.deepEqual(r.env.state.selectedPanels, [null]);

    // Now seed a batch and reload through the page's own empty-state path: open the dialog from the overlay seam.
    batches = [trashBatch()];
    r.env.instance.openEmptyDialog({ count: 2 });
    await r.renderer.flush();
    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'empty dialog');
    assert.equal(dialog.props['aria-label'], '清空回收站？');
    assert.equal(dialog.props['aria-modal'], 'true');
    text = hostText(dialog);
    assert.ok(text.includes('回收站中的 2 个会话将被永久删除，无法恢复。'));
    assert.equal(hostAll(dialog, (n) => n.props.className === 'dsh-sd-warning-icon').length, 1);
    const cancel = clickText(dialog, 'BUTTON', '取消', dialog);
    assert.equal(cancel.props['data-modal-autofocus'], '');
    await r.renderer.flush();
    assert.equal(r.env.instance.stores.dialog.getSnapshot(), null);
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);

    r.env.instance.openEmptyDialog({ count: 2 });
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'empty dialog again');
    clickText(dialog, 'BUTTON', '清空回收站', dialog);
    await r.renderer.flush();
    const emptyCall = captured.calls.find((call) => call.body.op === 'empty');
    assert.deepEqual(emptyCall.body, { op: 'empty', confirm: true });
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    text = hostText(r.renderer.root);
    assert.ok(text.includes('回收站已清空'));
    assert.ok(text.includes('回收站为空'));
    assert.equal(r.env.state.refreshCalls, 1);
    assert.equal(captured.calls.filter((call) => call.body.op === 'listTrash').length >= 2, true);
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: session menu → dialog A → delete → undo toast → restore', async () => {
  const previousFetch = globalThis.fetch;
  const plan = {
    sessionId: 's2', title: '会话二', workspace: null, live: false, running: false,
    activity: [], subagents: { count: 0, items: [] }, schedules: { activeCount: 0, otherCount: 0 },
    retentionDays: 7, canDelete: true, blockers: [], warnings: [], policy: { livePolicy: 'auto', stopTimeoutMs: 15000 },
  };
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'plan') return makeResponse({ body: { ok: true, value: plan } });
    if (call.body.op === 'delete') {
      return makeResponse({ body: { ok: true, value: { sessionId: 's2', batchId: 'b1', expiresAt: Date.now() + 7 * DAY, deleted: ['s2'], subagents: [], stopped: false, memoryResident: false, filesRemaining: [], scheduleRemoved: [], warnings: [] } } });
    }
    if (call.body.op === 'restore') {
      return makeResponse({ body: { ok: true, value: { batchId: 'b1', restored: ['s2'], workspaceRestored: true, archived: false, pinned: false, scheduleNotRestored: 0, warnings: [] } } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv();
  try {
    r.renderer.render();
    await r.renderer.flush();
    const menu = getMenu(r.env.state, 'session-delete.delete');
    const action = menu.resolve({ sessionId: 's2', displayTitle: '会话二' })[0];
    const trigger = hostOne(r.renderer.root, (n) => n.tagName === 'BUTTON' && hostText(n) === '清空回收站');
    r.doc.activeElement = trigger;
    action.run();
    await r.renderer.flush();

    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'delete dialog');
    assert.equal(dialog.props['aria-label'], '删除会话');
    let text = hostText(dialog);
    assert.ok(text.includes('“会话二”将移入回收站，7 天内可恢复。'));
    const cancel = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '取消');
    assert.equal(cancel.props['data-modal-autofocus'], '');
    assert.equal(r.doc.activeElement, cancel, 'initial focus lands on Cancel');
    const close = hostOne(dialog, (n) => n.props.className === 'dsh-sd-close');
    assert.equal(close.props['aria-label'], '关闭');
    const planCall = captured.calls.find((call) => call.body.op === 'plan');
    assert.deepEqual(planCall.body, { op: 'plan', sessionId: 's2', displayTitle: '会话二' });

    clickText(dialog, 'BUTTON', '删除会话', dialog);
    await r.renderer.flush();
    const deleteCall = captured.calls.find((call) => call.body.op === 'delete');
    assert.deepEqual(deleteCall.body, { op: 'delete', sessionId: 's2', displayTitle: '会话二', includeSubagents: true });
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(r.env.instance.stores.dialog.getSnapshot(), null);
    assert.equal(r.env.state.refreshCalls, 1);
    const undoToast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'undo toast');
    assert.equal(hostText(undoToast), '会话已移入回收站，可撤销或打开回收站');
    assert.equal(undoToast.props.style['--dsh-sd-toast-hold'], '6000ms');
    const toastButtons = hostAll(undoToast, (n) => n.tagName === 'BUTTON');
    assert.deepEqual(toastButtons.map(hostText), ['撤销', '打开回收站']);

    clickText(undoToast, 'BUTTON', '撤销', undoToast);
    await r.renderer.flush();
    const restoreCall = captured.calls.find((call) => call.body.op === 'restore');
    assert.deepEqual(restoreCall.body, { op: 'restore', batchId: 'b1' });
    const restoredToast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'restored toast');
    assert.equal(hostText(restoredToast), '会话已恢复');
    assert.equal(r.env.state.refreshCalls, 2);
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: form C + running (activity list, stopActivity, startSession, stopped toast)', async () => {
  const previousFetch = globalThis.fetch;
  const plan = {
    sessionId: 's1', title: '修复 Windows 沙箱 ACL', workspace: { workspaceId: 'w1', title: '项目' },
    live: true, running: true,
    activity: [
      { kind: 'turn', items: [] },
      { kind: 'subagent', items: [{ id: 'a', label: '调研插件' }, { id: 'b', label: '验证权限' }] },
      { kind: 'schedule', items: [{ id: 'q', label: '每日检查' }] },
    ],
    subagents: { count: 2, items: [] }, schedules: { activeCount: 1, otherCount: 0 },
    retentionDays: 7, canDelete: true, blockers: [], warnings: [], policy: { livePolicy: 'auto', stopTimeoutMs: 15000 },
  };
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'plan') return makeResponse({ body: { ok: true, value: plan } });
    if (call.body.op === 'delete') {
      return makeResponse({ body: { ok: true, value: { sessionId: 's1', batchId: 'b1', expiresAt: Date.now() + 7 * DAY, deleted: ['s1', 'a', 'b'], subagents: ['a', 'b'], stopped: true, memoryResident: false, filesRemaining: [], scheduleRemoved: [{ id: 'q', kind: 'active' }], warnings: [] } } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv({ currentSessions: ['s1'] });
  try {
    r.renderer.render();
    await r.renderer.flush();
    const action = getMenu(r.env.state, 'session-delete.delete').resolve({ sessionId: 's1', displayTitle: '修复 Windows 沙箱 ACL' })[0];
    action.run();
    await r.renderer.flush();
    const dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'running dialog');
    assert.equal(dialog.props['aria-label'], '删除当前会话？');
    const text = hostText(dialog);
    assert.ok(text.includes('仍有正在进行的工作'));
    assert.ok(text.includes('此会话当前已打开，删除后将返回新会话页面。'));
    assert.equal(hostAll(dialog, (n) => n.props['aria-label'] === '将被停止的工作').length, 1);
    assert.ok(text.includes('进行中的回合'));
    assert.ok(text.includes('2 个运行中的子智能体：调研插件、验证权限'));
    assert.ok(text.includes('1 条定时提醒：每日检查'));
    assert.ok(text.includes('子代理会话会随同一批移入回收站。'));
    clickText(dialog, 'BUTTON', '停止并删除', dialog);
    await r.renderer.flush();
    const deleteCall = captured.calls.find((call) => call.body.op === 'delete');
    assert.deepEqual(deleteCall.body, { op: 'delete', sessionId: 's1', displayTitle: '修复 Windows 沙箱 ACL', stopActivity: true, includeSubagents: true });
    assert.equal(r.env.state.startSessionCalls, 1);
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    const toast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'stopped toast');
    assert.equal(hostText(toast), '已停止并移入回收站，可撤销或打开回收站');
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: blocker disables confirm; plan failure shows alert and retry recovers', async () => {
  const previousFetch = globalThis.fetch;
  let planFails = true;
  let blocked = false;
  const plan = {
    sessionId: 's2', title: '会话二', running: false, activity: [],
    subagents: { count: 0, items: [] }, schedules: { activeCount: 0, otherCount: 0 },
    retentionDays: 7, canDelete: true, blockers: [],
  };
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'plan') {
      if (planFails) throw new TypeError('Failed to fetch');
      return makeResponse({ body: { ok: true, value: blocked ? { ...plan, canDelete: false, blockers: [{ code: 'session-delete/live-session', message: 'live' }] } : plan } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv();
  try {
    r.renderer.render();
    await r.renderer.flush();
    getMenu(r.env.state, 'session-delete.delete').resolve({ sessionId: 's2', displayTitle: '会话二' })[0].run();
    await r.renderer.flush();
    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'plan error dialog');
    let text = hostText(dialog);
    assert.ok(text.includes('网络错误，请检查连接后重试。'));
    const confirm = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '删除会话');
    assert.equal(confirm.props.disabled, true);
    assert.equal(captured.calls.filter((call) => call.body.op === 'plan').length, 1);
    assert.equal(hostAll(dialog, (n) => n.props.role === 'alert').length, 1);

    planFails = false;
    clickText(dialog, 'BUTTON', '重试', dialog);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'recovered dialog');
    text = hostText(dialog);
    assert.ok(text.includes('“会话二”将移入回收站，7 天内可恢复。'));
    assert.equal(captured.calls.filter((call) => call.body.op === 'plan').length, 2);
    assert.equal(hostAll(dialog, (n) => n.props.role === 'alert').length, 0);
    const enabledConfirm = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '删除会话');
    assert.equal(enabledConfirm.props.disabled, false);
    // Cancel closes and restores focus to the captured trigger (a row button here).
    const trigger = hostOne(r.renderer.root, (n) => n.tagName === 'BUTTON' && hostText(n) === '清空回收站');
    r.doc.activeElement = trigger;
    clickText(dialog, 'BUTTON', '取消', dialog);
    await r.renderer.flush();
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }

  // Blocker path: confirm disabled and the mapped reason is in the body.
  const r2 = setupRenderEnv();
  const captured2 = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'plan') {
      return makeResponse({ body: { ok: true, value: { ...plan, canDelete: false, blockers: [{ code: 'session-delete/live-session', message: 'live' }] } } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured2.fetchImpl;
  try {
    r2.renderer.render();
    await r2.renderer.flush();
    getMenu(r2.env.state, 'session-delete.delete').resolve({ sessionId: 's2', displayTitle: '会话二' })[0].run();
    await r2.renderer.flush();
    const dialog = hostOne(r2.renderer.root, (n) => n.props.role === 'dialog', 'blocked dialog');
    const text = hostText(dialog);
    assert.ok(text.includes('会话仍在运行或被占用，暂时无法删除。'));
    const confirm = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '删除会话');
    assert.equal(confirm.props.disabled, true);
    clickText(dialog, 'BUTTON', '取消', dialog);
    await r2.renderer.flush();
    assert.equal(hostAll(r2.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(captured2.calls.filter((call) => call.body.op === 'delete').length, 0);
  } finally {
    r2.renderer.unmount();
    r2.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: sidebar plans only picked IDs; submit exactly the checked eligible rows', async () => {
  const previousFetch = globalThis.fetch;
  const captured = captureFetch(({ body }) => {
    if (body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { batches: [] } } });
    if (body.op === 'plan') return makeResponse({ body: { ok: true, value: {
      sessionId: body.sessionId, title: body.sessionId, canDelete: body.sessionId !== 'blocked',
    } } });
    if (body.op === 'deleteBatch') return makeStreamResponse({ chunks: [
      '{"type":"item","sessionId":"b","ok":true,"batchId":"trash"}\n{"type":"done","deleted":1,"failed":0}',
    ] });
    throw new Error('unexpected op ' + body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv();
  try {
    r.renderer.render();
    await r.renderer.flush();
    r.env.instance.openBatchDialog({workspaceId:'sidebar-selection', initialIds:['a','blocked','b','a']});
    await r.renderer.flush();
    const calls = op => captured.calls.filter(c => c.body.op === op).map(c => c.body);
    assert.deepEqual(calls('plan').map(c => c.sessionId), ['a','blocked','b']);
    assert.deepEqual(calls('workspacePlan'), []);
    const dialog = () => hostOne(r.renderer.root, n => n.props.role === 'dialog');
    const boxes = () => hostAll(dialog(), n => n.props.type === 'checkbox');
    assert.deepEqual(boxes().map(n => n.props.checked), [true,false,true]);
    assert.equal(boxes()[1].props.disabled,true);
    toggleCheckbox(boxes()[0]);
    await r.renderer.flush();
    assert.deepEqual(boxes().map(n => n.props.checked), [false,false,true]);
    assert.deepEqual(calls('deleteBatch'), []);
    clickText(dialog(), 'BUTTON', '移入回收站（1）');
    await r.renderer.flush();
    assert.deepEqual(calls('deleteBatch').map(c => c.sessionIds), [['b']]);
  } finally {
    r.renderer.unmount(); r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: workspace batch selection → NDJSON success → undo → restore all batchIds', async () => {
  const previousFetch = globalThis.fetch;
  let deleteRuns = 0;
  const plan = {
    workspace: { workspaceId: 'w1', title: '项目', path: 'C:/proj' },
    sessions: [
      { sessionId: 's1', title: '会话一', archived: false, pinned: false, live: true, running: true, subagentsCount: 2, bytes: 2048, canDelete: true, blockers: [] },
      { sessionId: 's2', title: '会话二', archived: true, pinned: false, live: false, running: false, subagentsCount: 0, bytes: 0, canDelete: true, blockers: [] },
      { sessionId: 's3', title: '会话三', archived: false, pinned: false, live: true, running: false, subagentsCount: 0, bytes: 10, canDelete: false, blockers: [{ code: 'session-delete/live-session', message: 'live' }] },
    ],
  };
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'workspacePlan') return makeResponse({ body: { ok: true, value: plan } });
    if (call.body.op === 'deleteBatch') {
      deleteRuns += 1;
      return makeStreamResponse({
        chunks: [
          '{"type":"item","sessionId":"s1","ok":true,"batchId":"b1","expiresAt":1797999492000}\n',
          '{"type":"item","sessionId":"s2","ok":true,"batchId":"b2","expiresAt":1797999492000}\n{"type":"done","deleted":2,"failed":0}',
        ],
      });
    }
    if (call.body.op === 'restore') {
      return makeResponse({ body: { ok: true, value: { batchId: call.body.batchId, restored: ['x'], workspaceRestored: true, archived: false, pinned: false, scheduleNotRestored: 0, warnings: [] } } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv({ currentSessions: ['s1'] });
  try {
    r.renderer.render();
    await r.renderer.flush();
    getMenu(r.env.state, 'session-delete.workspace-cleanup').resolve({ workspaceId: 'w1', path: 'C:/proj', displayTitle: '项目' })[0].run();
    await r.renderer.flush();
    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog');
    assert.equal(dialog.props['aria-label'], '清理本工作区会话');
    let text = hostText(dialog);
    assert.ok(text.includes('选择要移入回收站的会话。运行中的会话会先停止其工作；子代理会话随父会话一并移入。'));
    assert.ok(text.includes('工作区：项目'));
    assert.ok(text.includes('运行中'));
    assert.ok(text.includes('已归档'));
    assert.ok(text.includes('含 2 个子智能体'));
    assert.ok(text.includes('会话仍在运行或被占用，暂时无法删除。'));
    const planCall = captured.calls.find((call) => call.body.op === 'workspacePlan');
    assert.deepEqual(planCall.body, { op: 'workspacePlan', workspaceId: 'w1', titles: { s1: '会话一', s2: '会话二' } });

    let boxes = hostAll(dialog, (n) => n.tagName === 'INPUT' && n.props.type === 'checkbox');
    assert.equal(boxes.length, 3);
    assert.equal(boxes[2].props.disabled, true);
    const confirmInitial = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '移入回收站（0）');
    assert.equal(confirmInitial.props.disabled, true);
    assert.ok(text.includes('已选 0 项'));

    clickText(dialog, 'BUTTON', '全选', dialog);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog selected');
    assert.ok(hostText(dialog).includes('已选 2 项'));
    assert.equal(hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '移入回收站（2）').props.disabled, false);
    assert.ok(hostText(dialog).includes('所选会话包含当前打开的会话，完成后将返回新会话页面。'));

    // Toggle one row off and back on through the native checkboxes.
    boxes = hostAll(dialog, (n) => n.tagName === 'INPUT' && n.props.type === 'checkbox');
    toggleCheckbox(boxes[1]);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog one selected');
    assert.ok(hostText(dialog).includes('已选 1 项'));
    boxes = hostAll(dialog, (n) => n.tagName === 'INPUT' && n.props.type === 'checkbox');
    toggleCheckbox(boxes[1]);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog two selected');
    assert.ok(hostText(dialog).includes('已选 2 项'));

    clickText(dialog, 'BUTTON', '移入回收站（2）', dialog);
    await r.renderer.flush();
    assert.equal(deleteRuns, 1);
    const batchCall = captured.calls.find((call) => call.body.op === 'deleteBatch');
    assert.equal(batchCall.init.headers.accept, 'application/x-ndjson');
    assert.deepEqual(batchCall.body, { op: 'deleteBatch', sessionIds: ['s1', 's2'], stopActivity: true, titles: { s1: '会话一', s2: '会话二' } });
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(r.env.state.startSessionCalls, 1);
    assert.equal(r.env.state.refreshCalls, 1);
    const toast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'batch undo toast');
    assert.ok(hostText(toast).includes('会话已移入回收站，可'));
    clickText(toast, 'BUTTON', '撤销', toast);
    await r.renderer.flush();
    const restores = captured.calls.filter((call) => call.body.op === 'restore').map((call) => call.body.batchId);
    assert.deepEqual(restores, ['b1', 'b2']);
    const restoredToast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'batch restored toast');
    assert.equal(hostText(restoredToast), '会话已恢复');
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: batch deleting a blank current session (batchId null) navigates and shows short toast', async () => {
  const previousFetch = globalThis.fetch;
  const plan = {
    workspace: { workspaceId: 'w1', title: '项目' },
    sessions: [{ sessionId: 'blank1', title: '空白会话', canDelete: true, blockers: [] }],
  };
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'workspacePlan') return makeResponse({ body: { ok: true, value: plan } });
    if (call.body.op === 'deleteBatch') {
      return makeStreamResponse({
        chunks: ['{"type":"item","sessionId":"blank1","ok":true,"batchId":null,"expiresAt":null}\n{"type":"done","deleted":1,"failed":0}'],
      });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv({ currentSessions: ['blank1'] });
  try {
    r.renderer.render();
    await r.renderer.flush();
    getMenu(r.env.state, 'session-delete.workspace-cleanup').resolve({ workspaceId: 'w1', displayTitle: '项目' })[0].run();
    await r.renderer.flush();
    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog');
    clickText(dialog, 'BUTTON', '全选', dialog);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog selected');
    clickText(dialog, 'BUTTON', '移入回收站（1）', dialog);
    await r.renderer.flush();
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(r.env.state.startSessionCalls, 1, 'a blank current session still triggers navigation');
    const toast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'short toast');
    assert.equal(hostText(toast), '会话已删除');
    assert.equal(toast.props.style['--dsh-sd-toast-hold'], '3000ms');
    assert.equal(hostAll(toast, (n) => n.tagName === 'BUTTON').length, 0, 'no undo action without a batch');
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: workspace batch partial failure → retry failed items → current-session navigation', async () => {
  const previousFetch = globalThis.fetch;
  let deleteRuns = 0;
  const plan = {
    workspace: { workspaceId: 'w1', title: '项目', path: 'C:/proj' },
    sessions: [
      { sessionId: 's1', title: '会话一', archived: false, running: false, subagentsCount: 0, bytes: 0, canDelete: true, blockers: [] },
      { sessionId: 's2', title: '会话二', archived: false, running: true, subagentsCount: 0, bytes: 0, canDelete: true, blockers: [] },
    ],
  };
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'workspacePlan') return makeResponse({ body: { ok: true, value: plan } });
    if (call.body.op === 'deleteBatch') {
      deleteRuns += 1;
      if (deleteRuns === 1) {
        return makeStreamResponse({
          chunks: [
            '{"type":"item","sessionId":"s1","ok":true,"batchId":"b1","expiresAt":1797999492000}\n',
            '{"type":"item","sessionId":"s2","ok":false,"error":{"code":"session-delete/stop-timeout","message":"slow","details":{"timeoutMs":15000}}}\n',
            '{"type":"done","deleted":1,"failed":1}',
          ],
        });
      }
      return makeStreamResponse({
        chunks: ['{"type":"item","sessionId":"s2","ok":true,"batchId":"b3","expiresAt":1797999492000}\n{"type":"done","deleted":1,"failed":0}'],
      });
    }
    if (call.body.op === 'restore') {
      return makeResponse({ body: { ok: true, value: { batchId: call.body.batchId, restored: ['x'], workspaceRestored: true, archived: false, pinned: false, scheduleNotRestored: 0, warnings: [] } } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv({ currentSessions: ['s2'] });
  try {
    r.renderer.render();
    await r.renderer.flush();
    getMenu(r.env.state, 'session-delete.workspace-cleanup').resolve({ workspaceId: 'w1', displayTitle: '项目' })[0].run();
    await r.renderer.flush();
    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog');
    clickText(dialog, 'BUTTON', '全选', dialog);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog selected');
    clickText(dialog, 'BUTTON', '移入回收站（2）', dialog);
    await r.renderer.flush();

    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'partial batch dialog');
    let text = hostText(dialog);
    assert.ok(text.includes('已移入 1 个会话，1 个失败。'));
    assert.ok(text.includes('已移入回收站'));
    assert.ok(text.includes('失败：停止会话超时（15 秒），未做任何更改。'));
    assert.equal(r.env.state.startSessionCalls, 0, 'current session was not deleted in the first run');
    const retry = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '重试失败项');
    const done = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '完成');
    assert.equal(done.props['data-modal-autofocus'], '');
    assert.equal(retry.props.disabled, false);
    assert.equal(captured.calls.filter((call) => call.body.op === 'deleteBatch').length, 1);
    let boxes = hostAll(dialog, (n) => n.tagName === 'INPUT' && n.props.type === 'checkbox');
    assert.equal(boxes.every((box) => box.props.disabled === true && box.props.checked === true), true);
    assert.equal(r.env.state.startSessionCalls, 0);

    // Retrying must submit only the failed item.
    clickText(dialog, 'BUTTON', '重试失败项', dialog);
    await r.renderer.flush();
    const runs = captured.calls.filter((call) => call.body.op === 'deleteBatch');
    assert.equal(runs.length, 2);
    assert.deepEqual(runs[1].body.sessionIds, ['s2']);
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(r.env.state.startSessionCalls, 1, 'retried current session now navigates away');
    const toast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'undo toast after retry');
    assert.ok(hostText(toast).includes('会话已移入回收站，可'));
    clickText(toast, 'BUTTON', '撤销', toast);
    await r.renderer.flush();
    const restores = captured.calls.filter((call) => call.body.op === 'restore').map((call) => call.body.batchId);
    assert.deepEqual(restores, ['b1', 'b3'], 'undo restores only batches that succeeded');
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: batch partial "完成" closes, toasts successes only, no navigation', async () => {
  const previousFetch = globalThis.fetch;
  const plan = {
    workspace: { workspaceId: 'w1', title: '项目' },
    sessions: [
      { sessionId: 's1', title: '会话一', canDelete: true, blockers: [] },
      { sessionId: 's2', title: '会话二', canDelete: true, blockers: [] },
    ],
  };
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'workspacePlan') return makeResponse({ body: { ok: true, value: plan } });
    if (call.body.op === 'deleteBatch') {
      return makeStreamResponse({
        chunks: [
          '{"type":"item","sessionId":"s1","ok":true,"batchId":"b1","expiresAt":1797999492000}\n',
          '{"type":"item","sessionId":"s2","ok":false,"error":{"code":"session-delete/busy","message":"busy"}}\n',
          '{"type":"done","deleted":1,"failed":1}',
        ],
      });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv();
  try {
    r.renderer.render();
    await r.renderer.flush();
    getMenu(r.env.state, 'session-delete.workspace-cleanup').resolve({ workspaceId: 'w1', displayTitle: '项目' })[0].run();
    await r.renderer.flush();
    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog');
    clickText(dialog, 'BUTTON', '全选', dialog);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'batch dialog selected');
    clickText(dialog, 'BUTTON', '移入回收站（2）', dialog);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'partial dialog');
    assert.ok(hostText(dialog).includes('失败：操作正忙，请稍后重试。'));
    clickText(dialog, 'BUTTON', '完成', dialog);
    await r.renderer.flush();
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(r.env.state.startSessionCalls, 0);
    assert.equal(r.env.state.refreshCalls, 1);
    const toast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'success-only toast');
    assert.ok(hostText(toast).includes('会话已移入回收站，可'));
    const restored = r.env.instance.stores.toast.getSnapshot();
    assert.equal(restored.actions.length, 2);
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: purge row dialog, warning copy, Esc/backdrop close, focus restore', async () => {
  const previousFetch = globalThis.fetch;
  let batches = [trashBatch({ batchId: 'b1', title: '旧实验记录', sessionCount: 1, subagentCount: 0 })];
  let purgeFails = true;
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: batches.length, batches } } });
    if (call.body.op === 'purge') {
      if (purgeFails) {
        return makeResponse({ body: { ok: false, error: { code: 'session-delete/purge-failed', message: 'blocked' } } });
      }
      batches = [];
      return makeResponse({ body: { ok: true, value: { batchId: 'b1', purged: true, freedBytes: 1024, projcacheRemoved: 0 } } });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv();
  try {
    r.renderer.render();
    await r.renderer.flush();
    const row = hostOne(r.renderer.root, (n) => n.tagName === 'LI' && hostText(n).includes('旧实验记录'), 'trash row');
    const purgeButton = hostOne(row, (n) => n.tagName === 'BUTTON' && hostText(n) === '彻底删除');
    r.doc.activeElement = purgeButton;
    clickNode(purgeButton);
    await r.renderer.flush();

    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'purge dialog');
    assert.equal(dialog.props['aria-label'], '彻底删除会话？');
    const text = hostText(dialog);
    assert.ok(text.includes('“旧实验记录”及其全部消息记录将被永久删除，无法恢复。'));
    assert.equal(hostAll(dialog, (n) => n.props.className === 'dsh-sd-warning-icon').length, 1);
    const cancel = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '取消');
    assert.equal(cancel.props['data-modal-autofocus'], '');
    assert.equal(r.doc.activeElement, cancel);

    // Esc only when not busy; here it closes and restores focus to the row button that opened it.
    const esc = pressKey(r.doc, 'Escape');
    assert.equal(esc.defaultPrevented, true);
    await r.renderer.flush();
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(r.doc.activeElement, purgeButton, 'focus returns to the opening control');

    // Backdrop click closes too; open again from the row.
    r.doc.activeElement = purgeButton;
    clickNode(purgeButton);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'purge dialog 2');
    // The mask is the dialog's sibling inside the root layer (as in the native Modal DOM).
    const mask = hostOne(r.renderer.root, (n) => n.props.className === 'dsh-sd-mask');
    assert.equal(mask.props['aria-hidden'], 'true');
    clickNode(mask);
    await r.renderer.flush();
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);

    // Failed purge keeps the dialog open with role=alert and re-enables the buttons.
    r.doc.activeElement = purgeButton;
    clickNode(purgeButton);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'purge dialog 3');
    clickText(dialog, 'BUTTON', '彻底删除', dialog);
    await r.renderer.flush();
    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'purge dialog error');
    assert.ok(hostText(dialog).includes('彻底删除失败。'));
    assert.equal(hostAll(dialog, (n) => n.props.role === 'alert').length, 1);
    const confirm = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '彻底删除');
    assert.equal(confirm.props.disabled, false);
    assert.equal(captured.calls.filter((call) => call.body.op === 'purge').length, 1);

    // Retry succeeds: dialog closes, list reloads empty, success toast shows.
    purgeFails = false;
    clickNode(confirm);
    await r.renderer.flush();
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.ok(hostText(r.renderer.root).includes('回收站已清空') || hostText(r.renderer.root).includes('回收站为空'));
    const toast = hostOne(r.renderer.root, (n) => n.props.role === 'alert' && n.props.className === 'dsh-sd-toast', 'purge toast');
    assert.equal(hostText(toast), '已彻底删除会话');
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('render: busy modal locks Esc/mask, keeps focus inside, recovers after settle', async () => {
  const previousFetch = globalThis.fetch;
  let resolveDelete;
  const plan = {
    sessionId: 's2', title: '会话二', running: false, activity: [],
    subagents: { count: 0, items: [] }, schedules: { activeCount: 0, otherCount: 0 },
    retentionDays: 7, canDelete: true, blockers: [],
  };
  const captured = captureFetch((call) => {
    if (call.body.op === 'listTrash') return makeResponse({ body: { ok: true, value: { retentionDays: 7, total: 0, batches: [] } } });
    if (call.body.op === 'plan') return makeResponse({ body: { ok: true, value: plan } });
    if (call.body.op === 'delete') {
      return new Promise((resolve) => {
        resolveDelete = () => resolve(makeResponse({ body: { ok: true, value: { sessionId: 's2', batchId: 'b1', expiresAt: Date.now() + 7 * DAY, deleted: ['s2'], subagents: [], stopped: false, memoryResident: false, filesRemaining: [], scheduleRemoved: [], warnings: [] } } }));
      });
    }
    throw new Error('unexpected op ' + call.body.op);
  });
  globalThis.fetch = captured.fetchImpl;
  const r = setupRenderEnv();
  try {
    r.renderer.render();
    await r.renderer.flush();
    getMenu(r.env.state, 'session-delete.delete').resolve({ sessionId: 's2', displayTitle: '会话二' })[0].run();
    await r.renderer.flush();
    let dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'delete dialog');
    clickText(dialog, 'BUTTON', '删除会话', dialog);
    r.renderer.render();

    dialog = hostOne(r.renderer.root, (n) => n.props.role === 'dialog', 'busy dialog');
    const text = hostText(dialog);
    assert.ok(text.includes('正在删除会话…'));
    const buttons = hostAll(dialog, (n) => n.tagName === 'BUTTON');
    const cancel = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '取消');
    const confirm = hostOne(dialog, (n) => n.tagName === 'BUTTON' && hostText(n) === '删除会话');
    assert.equal(cancel.props.disabled, true);
    assert.equal(confirm.props.disabled, true);
    assert.ok(dialog.contains(r.doc.activeElement), 'focus stays inside the busy dialog');

    // Esc and backdrop clicks are ignored while busy.
    const esc = pressKey(r.doc, 'Escape');
    assert.equal(r.env.instance.stores.dialog.getSnapshot() !== null, true);
    assert.equal(esc.defaultPrevented, true);
    const mask = hostOne(r.renderer.root, (n) => n.props.className === 'dsh-sd-mask');
    clickNode(mask);
    assert.equal(r.env.instance.stores.dialog.getSnapshot() !== null, true);

    // Tab from the close button wraps to the close button again (only focusable control while busy).
    const close = hostOne(dialog, (n) => n.props.className === 'dsh-sd-close');
    close.focus();
    pressKey(r.doc, 'Tab');
    assert.equal(r.doc.activeElement, close);
    pressKey(r.doc, 'Tab', { shiftKey: true });
    assert.equal(r.doc.activeElement, close);

    resolveDelete();
    await r.renderer.flush();
    assert.equal(hostAll(r.renderer.root, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(r.env.instance.stores.dialog.getSnapshot(), null);
    assert.ok(hostText(r.renderer.root).includes('会话已移入回收站，可'));
  } finally {
    r.renderer.unmount();
    r.env.cleanup();
    if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch;
  }
});

await test('style: all/workspace/session checkboxes share one content-left anchor', async () => {
  // The top bar and the DSH tree rows must use the same transparent paint-inset
  // border + row padding so the checkboxes line up across desktop and phone DPRs.
  assert.ok(source.includes('.dsh-sd-multi-bar { position:absolute; inset:0; display:flex; align-items:center; flex-wrap:nowrap; gap:3px; border-left:var(--dsh-sidebar-paint-inset,3px) solid transparent; padding:0 6px 0 calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));'));
  assert.ok(source.includes('.dsh-sd-multi-list [data-sd-pick] { position:relative; }'));
  assert.ok(source.includes('.dsh-sd-multi-list [data-sd-pick] > :first-child { position:static; }'));
  assert.ok(source.includes('.dsh-sd-multi-list input[data-sd-check] { position:absolute; top:50%; left:calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 3px) + var(--dsh-workspace-indent, 0px)); transform:translateY(-50%); pointer-events:none; }'));
  assert.ok(!source.includes('left:50%; transform:translate(-50%,-50%); pointer-events:none;'), 'slot-centered session checkbox rule must be gone');
});

/* ------------------------------------------------------------------ *
 * 8. End state
 * ------------------------------------------------------------------ */

delete globalThis.__dshSessionDeleteTest;

const failed = results.filter((item) => !item.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' tests passed');
if (failed.length > 0) {
  console.error('Failed: ' + failed.map((item) => item.name).join('; '));
  process.exitCode = 1;
}
