/**
 * Pickers for categories and tags.
 *
 * - categories: every existing category is a pill; click to toggle. "+ 新分类"
 *   opens a small input with the same search-or-create behaviour as tags.
 * - tags: chips for the selected tags, an input that searches existing tags
 *   (most used first) and offers to create a new one, plus a row of popular
 *   tags to add with one click.
 *
 * New names that differ from an existing one only by case reuse the existing
 * spelling, so "test" never sits next to "Test" by accident.
 */

let uid = 0;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'class') node.className = value;
    else if (key in node && typeof value !== 'string') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

const fold = (text) => text.trim().toLocaleLowerCase();

/** Shared state: known names with post counts, the selection, and add/remove that keep spelling consistent. */
function model(options, value, onChange) {
  const known = new Map(options.map(({ name, count }) => [name, count]));
  for (const name of value) if (!known.has(name)) known.set(name, 0);
  const selected = [...value];
  return {
    known,
    selected,
    has: (name) => selected.some((s) => fold(s) === fold(name)),
    canonical: (name) => [...known.keys()].find((k) => fold(k) === fold(name)) ?? name.trim(),
    add(name) {
      const value_ = this.canonical(name);
      if (!value_ || this.has(value_)) return false;
      selected.push(value_);
      if (!known.has(value_)) known.set(value_, 0);
      onChange([...selected]);
      return true;
    },
    remove(name) {
      const index = selected.indexOf(name);
      if (index === -1) return;
      selected.splice(index, 1);
      onChange([...selected]);
    },
  };
}

/**
 * A text input with a suggestion list under it. onPick(name) receives either an
 * existing name or the typed text; exclude(name) hides names already chosen.
 */
function combo({ state, placeholder, onPick, onEscape, onBackspaceEmpty, createLabel }) {
  const id = `picker-${++uid}`;
  const input = el('input', {
    class: 'picker-input', placeholder, autocomplete: 'off', spellcheck: false,
    role: 'combobox', 'aria-expanded': 'false', 'aria-controls': id, 'aria-autocomplete': 'list',
  });
  const menu = el('ul', { class: 'picker-menu', id, role: 'listbox', hidden: true });
  let items = [];
  let active = 0;

  function suggestions() {
    const query = fold(input.value);
    const available = [...state.known].filter(([name]) => !state.has(name));
    const matched = available.filter(([name]) => !query || fold(name).includes(query))
      // Exact match first, then names starting with the query, then most used.
      .sort(([a, ca], [b, cb]) => {
        const rank = (name) => (fold(name) === query ? 0 : fold(name).startsWith(query) ? 1 : 2);
        return rank(a) - rank(b) || cb - ca || a.localeCompare(b);
      })
      .slice(0, 8)
      .map(([name, count]) => ({ name, count }));
    const typed = input.value.trim();
    const exists = [...state.known.keys()].some((k) => fold(k) === query);
    if (typed && !exists) {
      // "jav" + Enter means Java; "Brand New" + Enter means a new tag.
      const prefixMatch = matched.some((item) => fold(item.name).startsWith(query));
      const create = { name: typed, create: true };
      if (prefixMatch) matched.push(create);
      else matched.unshift(create);
    }
    return matched;
  }

  function render() {
    items = suggestions();
    active = Math.min(active, Math.max(items.length - 1, 0));
    const show = document.activeElement === input && items.length > 0;
    menu.hidden = !show;
    input.setAttribute('aria-expanded', String(show));
    menu.replaceChildren(...items.map((item, index) => el('li', {
      id: `${id}-${index}`,
      role: 'option',
      class: `picker-option${index === active ? ' active' : ''}${item.create ? ' create' : ''}`,
      'aria-selected': String(index === active),
      // mousedown, not click: keep focus in the input so the menu doesn't close first.
      onmousedown: (event) => {
        event.preventDefault();
        pick(item.name);
      },
      onmousemove: () => {
        if (active !== index) {
          active = index;
          render();
        }
      },
    }, item.create
      ? [el('span', { class: 'picker-plus' }, '+'), `${createLabel} “${item.name}”`]
      : [el('span', {}, item.name), el('span', { class: 'picker-count' }, item.count ? `${item.count} 篇` : '新')])));
    if (show) input.setAttribute('aria-activedescendant', `${id}-${active}`);
    else input.removeAttribute('aria-activedescendant');
  }

  function pick(name) {
    onPick(name);
    input.value = '';
    active = 0;
    render();
  }

  input.addEventListener('input', () => {
    // Typing a comma (half or full width) or 、 commits what came before it.
    const parts = input.value.split(/[,，、]/);
    if (parts.length > 1) {
      for (const part of parts.slice(0, -1)) if (part.trim()) onPick(part);
      input.value = parts.at(-1);
    }
    active = 0;
    render();
  });
  input.addEventListener('focus', render);
  input.addEventListener('blur', () => {
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return; // Chinese IME is still choosing characters.
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!items.length) return;
      active = (active + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!fold(input.value)) return;
      pick((items[active] ?? { name: input.value }).name);
    } else if (event.key === 'Escape') {
      if (input.value) {
        input.value = '';
        render();
      } else {
        onEscape?.();
      }
    } else if (event.key === 'Backspace' && !input.value) {
      onBackspaceEmpty?.();
    }
  });

  return { input, menu, render };
}

/** Tags: selected chips + search/create input + popular tags. */
export function tagPicker({ options, value, onChange }) {
  const state = model(options, value, onChange);
  // Only the chip list is redrawn; moving the input would drop its focus mid-typing.
  const chipList = el('span', { class: 'chip-list' });
  const popular = el('div', { class: 'popular' });

  const box = combo({
    state,
    placeholder: '搜索或新建标签',
    createLabel: '新建标签',
    onPick: (name) => {
      state.add(name);
      draw();
    },
    onBackspaceEmpty: () => {
      const last = state.selected.at(-1);
      if (last) {
        state.remove(last);
        draw();
      }
    },
  });

  function draw() {
    chipList.replaceChildren(...state.selected.map((name) => el('span', { class: 'chip' }, name,
      el('button', {
        type: 'button', class: 'chip-remove', 'aria-label': `移除标签 ${name}`, title: '移除',
        onclick: () => {
          state.remove(name);
          draw();
          box.input.focus();
        },
      }, '×'))));
    const top = [...state.known].filter(([name, count]) => count > 0 && !state.has(name)).slice(0, 12);
    popular.replaceChildren(...(top.length ? [el('span', { class: 'popular-label' }, '常用'),
      ...top.map(([name]) => el('button', {
        type: 'button', class: 'suggest',
        onclick: () => {
          state.add(name);
          draw();
        },
      }, name))] : []));
    box.render();
  }

  const chips = el('div', { class: 'chips' }, chipList, box.input);
  const field = el('div', { class: 'picker', onclick: (event) => { if (event.target === field || event.target === chips) box.input.focus(); } }, chips, box.menu);
  draw();
  return { element: el('div', { class: 'picker-wrap' }, field, popular), get value() { return [...state.selected]; } };
}

/** Categories: all existing ones as toggle pills, plus a way to add a new one. */
export function categoryPicker({ options, value, onChange }) {
  const state = model(options, value, onChange);
  const pills = el('div', { class: 'pills', role: 'group', 'aria-label': '分类' });
  let adding = false;

  const box = combo({
    state,
    placeholder: '新分类名称',
    createLabel: '新建分类',
    onPick: (name) => {
      state.add(name);
      adding = false;
      draw();
    },
    onEscape: () => {
      adding = false;
      draw();
    },
  });
  box.input.addEventListener('blur', () => {
    if (adding && !box.input.value.trim()) {
      adding = false;
      setTimeout(draw);
    }
  });

  function draw() {
    const names = [...state.known.keys()];
    pills.replaceChildren(...names.map((name) => {
      const on = state.has(name);
      return el('button', {
        type: 'button', class: `pill${on ? ' on' : ''}`, 'aria-pressed': String(on),
        title: state.known.get(name) ? `${state.known.get(name)} 篇文章` : '新分类',
        onclick: () => {
          if (on) state.remove(name);
          else state.add(name);
          draw();
        },
      }, on ? '✓ ' : '', name);
    }), adding
      ? el('span', { class: 'pill-adding' }, box.input, box.menu)
      : el('button', {
        type: 'button', class: 'pill add',
        onclick: () => {
          adding = true;
          draw();
          box.input.focus();
        },
      }, '+ 新分类'));
  }

  draw();
  return { element: pills, get value() { return [...state.selected]; } };
}
