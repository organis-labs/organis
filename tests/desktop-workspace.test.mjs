import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../apps/desktop/composer.js', import.meta.url), 'utf8');

function workspace(width) {
  const elements = new Map();
  let focus;
  function get(selector) {
    if (!elements.has(selector)) {
      const handlers = new Map();
      elements.set(selector, {
        addEventListener: (name, listener) => handlers.set(name, listener),
        click: () => handlers.get('click')(),
        focus: () => { focus = selector; },
      });
    }
    return elements.get(selector);
  }
  const document = {
    querySelector(selector) {
      if (selector.includes(':enabled')) {
        const candidates = selector.split(', ').map(part => part.replace(':enabled', ''));
        return candidates.map(get).find(element => !element.disabled) ?? null;
      }
      return get(selector);
    },
  };
  const window = { matchMedia: query => ({ matches: width >= Number(query.match(/(\d+)px/)[1]) }) };
  vm.runInNewContext(source, { document, window });
  return { get, tools: get('#workspace'), focused: () => focus };
}

test('project tools open on wide windows and expand on demand in compact windows', () => {
  assert.equal(workspace(1000).tools.open, true);
  const { get, tools, focused } = workspace(640);
  assert.equal(tools.open, false);
  get('#session-query').disabled = true;
  get('[data-tool="sessions"]').click();
  assert.equal(tools.open, true);
  assert.equal(focused(), '#task-status');
  get('#session-query').disabled = false;
  get('[data-tool="sessions"]').click();
  assert.equal(focused(), '#session-query');
});

test('room shortcut respects locked controls and never creates a room', () => {
  const { get, tools, focused } = workspace(760);
  const shortcut = get('[data-tool="rooms"]');
  shortcut.click();
  assert.equal(focused(), '#room-search');
  get('#room-search').disabled = get('#room-select').disabled = get('#room-name').disabled = true;
  shortcut.click();
  assert.equal(tools.open, true);
  assert.equal(focused(), '#rooms-heading');
  get('#room-name').disabled = false;
  shortcut.click();
  assert.equal(focused(), '#room-name');
  get('#room-select').disabled = false;
  shortcut.click();
  assert.equal(focused(), '#room-select');
});
