import { Crepe } from '@milkdown/crepe';
import { remarkStringifyOptionsCtx } from '@milkdown/kit/core';
import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/frame.css';
import { categoryPicker, tagPicker } from './picker.js';
import './style.css';

const app = document.getElementById('app');
const dialog = document.getElementById('dialog');

/** Builds DOM without innerHTML, so post titles and file names are always text. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'class') el.className = value;
    else if (key in el && typeof value !== 'string') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return el;
}

async function api(method, path, body, headers = {}) {
  const init = { method, headers: { 'X-Studio': '1', ...headers } };
  if (body instanceof Blob) init.body = body;
  else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, init);
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : { error: await res.text() };
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status });
  return data;
}

const STATUS = { draft: '草稿', changed: '有改动', published: '已发布' };
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function showError(error) {
  openDialog(h('h2', {}, '出错了'), h('p', { class: 'error' }, error.message), h('div', { class: 'actions' }, h('button', { onclick: closeDialog }, '关闭')));
}

function openDialog(...content) {
  // Optional sections are passed as null; replaceChildren would print them as "null".
  dialog.replaceChildren(...content.filter((part) => part !== null && part !== undefined && part !== false));
  if (!dialog.open) dialog.showModal();
}
function closeDialog() {
  dialog.close();
}

/* ---------- Post list ---------- */

async function renderList() {
  let filter = '';
  const listEl = h('div', { class: 'posts' }, h('p', { class: 'muted' }, '加载中…'));
  let posts = [];

  const draw = () => {
    const q = filter.toLocaleLowerCase();
    const shown = posts.filter((p) => !q || `${p.title}\n${p.slug}`.toLocaleLowerCase().includes(q));
    listEl.replaceChildren(...shown.map((p) => h('a', { class: 'post', href: `#/edit/${encodeURIComponent(p.folder)}` },
      h('span', { class: `status ${p.status}` }, STATUS[p.status]),
      h('span', { class: 'title' }, p.title),
      h('span', { class: 'meta' }, p.date, p.ai ? ' · AI 辅助' : '')),
    ), ...(shown.length ? [] : [h('p', { class: 'muted' }, '没有匹配的文章。')]));
  };

  const title = h('input', { placeholder: '标题', required: true });
  const slug = h('input', { placeholder: '网址名，如 my-new-post', pattern: '[a-z0-9]+(-[a-z0-9]+)*', required: true });
  const form = h('form', {
    class: 'new',
    onsubmit: async (event) => {
      event.preventDefault();
      try {
        const { folder } = await api('POST', '/posts', { title: title.value, slug: slug.value });
        location.hash = `#/edit/${encodeURIComponent(folder)}`;
      } catch (error) {
        showError(error);
      }
    },
  }, title, slug, h('button', { type: 'submit', class: 'primary' }, '新建文章'));

  const syncButton = h('button', {
    onclick: async () => {
      syncButton.disabled = true;
      syncButton.textContent = '同步中…';
      try {
        const result = await api('POST', '/sync');
        openDialog(h('h2', {}, '同步完成'),
          h('p', {}, result.updated ? '已从 GitHub 拉取最新内容，没写完的草稿都还在。' : '已经是最新的了。'),
          result.differing?.length ? h('div', {}, h('p', {}, '这些文件和 GitHub 上的版本不同（发布后又改过，或在 GitHub 上被改过）：'),
            h('ul', {}, result.differing.map((f) => h('li', {}, h('code', {}, f))))) : null,
          h('div', { class: 'actions' }, h('button', { onclick: () => { closeDialog(); renderList(); } }, '好')));
      } catch (error) {
        showError(error);
      } finally {
        syncButton.disabled = false;
        syncButton.textContent = '同步';
      }
    },
  }, '同步');

  app.replaceChildren(h('header', {}, h('h1', {}, '写博客'), h('div', { class: 'spacer' }), syncButton),
    h('main', { class: 'list' }, form,
      h('input', { type: 'search', class: 'search', placeholder: '搜索标题或网址名', oninput: (e) => { filter = e.target.value; draw(); } }),
      listEl));
  try {
    posts = (await api('GET', '/posts')).sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title));
    draw();
  } catch (error) {
    showError(error);
  }
}

/* ---------- Editor ---------- */

let current = null; // { teardown } of the open editor

function displayUrl(folder, src) {
  if (/^(?:[a-z]+:|\/|#)/i.test(src)) return src;
  return `/files/${encodeURIComponent(folder)}/${src.replace(/^\.\//, '').split('/').map(encodeURIComponent).join('/')}`;
}

async function uploadImage(folder, file) {
  const { src } = await api('POST', `/posts/${encodeURIComponent(folder)}/images`, file, {
    'Content-Type': file.type || 'application/octet-stream',
    'X-File-Name': encodeURIComponent(file.name || 'image'),
  });
  return src;
}

const sameText = (a, b) => a.replace(/\s+$/, '') === b.replace(/\s+$/, '');

/**
 * Crepe stores an image's display size in its alt text ("![1.00](x.png)" when
 * there is no alt, "![alt|1.00](x.png)" otherwise). Resizing is turned off, so
 * the suffix is always 1.00; drop it so it never reaches the published alt text.
 */
const cleanMarkdown = (markdown) => markdown.replace(/!\[(?:([^\]]*?)\|)?1\.00\]\(/g, (_, alt = '') => `![${alt}](`);

async function renderEditor(folder) {
  let post;
  let terms;
  try {
    [post, terms] = await Promise.all([
      api('GET', `/posts/${encodeURIComponent(folder)}`),
      api('GET', '/taxonomy').catch(() => ({ categories: [], tags: [] })),
    ]);
  } catch (error) {
    showError(error);
    location.hash = '#/';
    return;
  }

  const state = { version: post.version, savedBody: post.body, savedFields: fieldsOf(post), pendingBody: null, timer: null, saving: null, broken: false };
  const statusEl = h('span', { class: 'save-status muted' }, '已保存');

  function fieldsOf(p) {
    return { title: p.title, date: p.date, categories: p.categories, tags: p.tags, ai_assisted: p.ai_assisted };
  }
  const inputs = {
    title: h('input', { class: 'title-input', value: post.title, placeholder: '标题' }),
    date: h('input', { type: 'date', value: post.date }),
    ai_assisted: h('input', { type: 'checkbox', checked: post.ai_assisted }),
  };
  // scheduleSave is defined below; the pickers only call it after user input.
  const categories = categoryPicker({ options: terms.categories, value: post.categories, onChange: () => scheduleSave() });
  const tags = tagPicker({ options: terms.tags, value: post.tags, onChange: () => scheduleSave() });
  const formFields = () => ({
    title: inputs.title.value,
    date: inputs.date.value,
    categories: categories.value,
    tags: tags.value,
    ai_assisted: inputs.ai_assisted.checked,
  });
  const changedFields = () => {
    const now = formFields();
    return Object.fromEntries(Object.entries(now).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(state.savedFields[k])
      && !(k === 'date' && !v)));
  };

  async function save() {
    clearTimeout(state.timer);
    if (state.broken) return;
    if (state.saving) await state.saving;
    const fields = changedFields();
    const body = state.pendingBody;
    if (!Object.keys(fields).length && body === null) return;
    statusEl.textContent = '保存中…';
    state.saving = (async () => {
      try {
        const result = await api('PUT', `/posts/${encodeURIComponent(folder)}`, { version: state.version, fields, ...(body !== null ? { body } : {}) });
        state.version = result.version;
        Object.assign(state.savedFields, fields);
        if (body !== null) {
          state.savedBody = body;
          if (state.pendingBody === body) state.pendingBody = null;
        }
        statusEl.textContent = '已保存';
      } catch (error) {
        statusEl.textContent = '没保存';
        if (error.status === 409) {
          state.broken = true;
          openDialog(h('h2', {}, '文件在别处被改过'),
            h('p', {}, '这篇文章在编辑器之外被修改了（比如在 VS Code 里）。为了不覆盖那些改动，这里先停止保存。重新载入后再继续。'),
            h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => { closeDialog(); renderEditor(folder); } }, '重新载入')));
        } else {
          showError(error);
        }
      } finally {
        state.saving = null;
      }
    })();
    await state.saving;
  }
  const scheduleSave = () => {
    statusEl.textContent = '未保存';
    clearTimeout(state.timer);
    state.timer = setTimeout(save, 800);
  };
  const onBody = (markdown) => {
    if (sameText(markdown, state.savedBody) && state.pendingBody === null) return;
    state.pendingBody = markdown;
    scheduleSave();
  };
  for (const input of Object.values(inputs)) input.addEventListener(input.type === 'checkbox' ? 'change' : 'input', scheduleSave);

  /* Editing area: rich text when the Markdown survives a round trip, otherwise source. */
  const editorHost = h('div', { class: 'editor-host' });
  const notice = h('div', { class: 'notice', hidden: true });
  let crepe = null;

  async function mountRich(markdown) {
    const root = h('div', { class: 'rich' });
    editorHost.replaceChildren(root);
    const upload = (file) => uploadImage(folder, file);
    crepe = new Crepe({
      root,
      defaultValue: markdown,
      features: { [Crepe.Feature.Latex]: false, [Crepe.Feature.AI]: false },
      featureConfigs: {
        [Crepe.Feature.Placeholder]: { text: '开始写…（输入 / 插入标题、图片、表格等）' },
        [Crepe.Feature.ImageBlock]: {
          onUpload: upload,
          blockOnUpload: upload,
          inlineOnUpload: upload,
          proxyDomURL: (src) => displayUrl(folder, src),
          blockUploadButton: '上传图片',
          blockUploadPlaceholderText: '或粘贴图片网址',
          blockConfirmButton: '确定',
          blockCaptionPlaceholderText: '图片说明（可不填）',
          inlineUploadButton: '上传',
          inlineUploadPlaceholderText: '或粘贴图片网址',
          inlineConfirmButton: '确定',
        },
      },
    });
    // The blog's existing posts use "-" for bullets; remark's default is "*".
    crepe.editor.config((ctx) => ctx.update(remarkStringifyOptionsCtx, (prev) => ({ ...prev, bullet: '-' })));
    crepe.on((listener) => listener.markdownUpdated((_ctx, md) => onBody(cleanMarkdown(md))));
    await crepe.create();
    return cleanMarkdown(crepe.getMarkdown());
  }

  function mountSource(markdown, reason) {
    const area = h('textarea', { class: 'source', spellcheck: false, value: markdown, oninput: () => onBody(area.value) });
    const insertImages = async (files) => {
      for (const file of files) {
        if (!file.type.startsWith('image/')) continue;
        try {
          const src = await uploadImage(folder, file);
          const text = `\n![](${src})\n`;
          const { selectionStart: s, selectionEnd: e } = area;
          area.setRangeText(text, s, e, 'end');
          onBody(area.value);
        } catch (error) {
          showError(error);
        }
      }
    };
    area.addEventListener('paste', (event) => {
      const files = [...(event.clipboardData?.files ?? [])];
      if (files.some((f) => f.type.startsWith('image/'))) {
        event.preventDefault();
        insertImages(files);
      }
    });
    area.addEventListener('drop', (event) => {
      const files = [...(event.dataTransfer?.files ?? [])];
      if (files.length) {
        event.preventDefault();
        insertImages(files);
      }
    });
    editorHost.replaceChildren(area);
    notice.hidden = false;
    notice.replaceChildren(h('span', {}, reason),
      h('button', {
        onclick: async () => {
          if (!confirm('富文本编辑器保存时会按它的规则重新排版整篇 Markdown（换行、列表符号、HTML 等可能变化）。确定切换？')) return;
          await save();
          notice.hidden = true;
          await mountRich(area.value);
        },
      }, '仍用富文本编辑'));
  }

  const startBody = post.body;
  try {
    const roundTrip = await mountRich(startBody);
    if (!sameText(roundTrip, startBody)) {
      await crepe.destroy();
      crepe = null;
      mountSource(startBody, '这篇文章里有富文本编辑器无法原样保留的格式（内联 SVG、HTML、手动换行等），为避免改坏，先用源码模式。粘贴、拖入图片照样可以。');
    }
  } catch (error) {
    crepe = null;
    mountSource(startBody, `富文本编辑器打不开这篇文章（${error.message}），已切换到源码模式。`);
  }

  /* Toolbar actions */
  const previewButton = h('button', {
    onclick: async () => {
      const tab = window.open('about:blank', '_blank');
      previewButton.disabled = true;
      previewButton.textContent = '启动预览…';
      try {
        await save();
        const { url } = await api('POST', `/posts/${encodeURIComponent(folder)}/preview`);
        if (tab) tab.location.href = url; else window.open(url, '_blank');
      } catch (error) {
        tab?.close();
        showError(error);
      } finally {
        previewButton.disabled = false;
        previewButton.textContent = '预览';
      }
    },
  }, '预览');

  const publishButton = h('button', { class: 'primary', onclick: () => publishFlow() }, post.published ? '发布更新' : '发布');

  async function publishFlow() {
    await save();
    if (state.broken) return;
    let unused = [];
    try {
      unused = await api('GET', `/posts/${encodeURIComponent(folder)}/unused-images`);
    } catch (error) {
      showError(error);
      return;
    }
    const date = inputs.date.value;
    const useToday = h('input', { type: 'checkbox', checked: true });
    const imageBoxes = unused.map((name) => ({ name, box: h('input', { type: 'checkbox', checked: true }) }));
    const go = h('button', { class: 'primary' }, '检查');
    openDialog(h('h2', {}, post.published ? '发布更新' : '发布'),
      !post.published && date && date !== today()
        ? h('label', { class: 'check' }, useToday, ` 文章日期是 ${date}，改成今天（${today()}）`) : null,
      imageBoxes.length ? h('div', {}, h('p', {}, '文章文件夹里有这些没用到的图片，发布会一起上传。勾选的会先删除：'),
        imageBoxes.map(({ name, box }) => h('label', { class: 'check' }, box, ' ', h('code', {}, name)))) : null,
      h('p', { class: 'muted' }, '会先检查 GitHub 上的版本，然后在最新的 main 上为这篇文章单独生成一次提交。此时还不会推送。'),
      h('div', { class: 'actions' }, h('button', { onclick: closeDialog }, '取消'), go));
    go.addEventListener('click', async () => {
      go.disabled = true;
      go.textContent = '检查中…';
      try {
        const plan = await api('POST', `/posts/${encodeURIComponent(folder)}/publish`, {
          useToday: !post.published && useToday.checked,
          deleteImages: imageBoxes.filter(({ box }) => box.checked).map(({ name }) => name),
        });
        await reloadMeta();
        if (plan.nothing) {
          openDialog(h('h2', {}, '没有要发布的'), h('p', {}, `这篇文章和 GitHub 上${plan.update ? ` ${plan.branch} 分支` : ''}的版本一样。`),
            h('div', { class: 'actions' }, h('button', { onclick: closeDialog }, '好')));
          return;
        }
        confirmPublish(plan);
      } catch (error) {
        showError(error);
      }
    });
  }

  function confirmPublish(plan) {
    const autoMerge = h('input', { type: 'checkbox', checked: true });
    const push = h('button', { class: 'primary' }, '推送并发布');
    const cancel = h('button', {}, '取消');
    openDialog(h('h2', {}, '确认发布'),
      h('p', {}, h('strong', {}, plan.message)),
      h('p', { class: 'muted' }, `分支 ${plan.branch}`, plan.openPr ? `，会更新已有的 PR：${plan.openPr}` : ''),
      h('pre', { class: 'files' }, plan.files),
      h('p', { class: 'warn' }, '推送后，这次提交里的所有内容都会在 GitHub 上公开。'),
      h('label', { class: 'check' }, autoMerge, ' 检查通过后自动合并上线'),
      h('div', { class: 'actions' }, cancel, push));
    cancel.addEventListener('click', async () => {
      await api('POST', `/publish/${plan.id}`, { confirm: false }).catch(() => {});
      closeDialog();
    });
    push.addEventListener('click', async () => {
      push.disabled = true;
      cancel.disabled = true;
      push.textContent = '推送中…';
      try {
        const result = await api('POST', `/publish/${plan.id}`, { confirm: true, autoMerge: autoMerge.checked });
        openDialog(h('h2', {}, '已提交'),
          h('p', {}, 'Pull request：', h('a', { href: result.url, target: '_blank', rel: 'noreferrer' }, result.url)),
          h('p', {}, result.autoMerge ? '检查通过后会自动合并上线。' : '没有开自动合并，需要你在 GitHub 上合并。'),
          h('p', { class: 'muted' }, '合并后，回到文章列表点“同步”，让本地和线上一致。'),
          h('div', { class: 'actions' }, h('button', { onclick: closeDialog }, '好')));
      } catch (error) {
        showError(error);
      }
    });
  }

  async function reloadMeta() {
    const fresh = await api('GET', `/posts/${encodeURIComponent(folder)}`);
    state.version = fresh.version;
    state.savedFields = fieldsOf(fresh);
    inputs.date.value = fresh.date;
  }

  const deleteButton = post.published ? null : h('button', {
    class: 'danger',
    onclick: async () => {
      if (!confirm(`删除草稿“${inputs.title.value}”和它文件夹里的所有图片？这一步无法撤销。`)) return;
      try {
        clearTimeout(state.timer);
        state.broken = true;
        await api('DELETE', `/posts/${encodeURIComponent(folder)}`);
        location.hash = '#/';
      } catch (error) {
        showError(error);
      }
    },
  }, '删除草稿');

  app.replaceChildren(
    h('header', {}, h('a', { href: '#/', class: 'back' }, '← 文章列表'), statusEl, h('div', { class: 'spacer' }), deleteButton, previewButton, publishButton),
    h('main', { class: 'editor' },
      inputs.title,
      h('section', { class: 'meta' },
        h('div', { class: 'meta-row' }, h('span', { class: 'meta-label' }, '分类'), categories.element),
        h('div', { class: 'meta-row' }, h('span', { class: 'meta-label' }, '标签'), tags.element),
        h('div', { class: 'meta-row meta-small' },
          h('label', { class: 'inline' }, '日期', inputs.date),
          h('label', { class: 'check' }, inputs.ai_assisted, ' AI 辅助写作'),
          h('span', { class: 'muted slug' }, `/posts/${post.slug}/`))),
      notice,
      editorHost));

  const onKey = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 's') {
      event.preventDefault();
      save();
    }
  };
  const onLeave = (event) => {
    if (state.timer || state.saving || state.pendingBody !== null || Object.keys(changedFields()).length) {
      event.preventDefault();
    }
  };
  window.addEventListener('keydown', onKey);
  window.addEventListener('beforeunload', onLeave);
  current = {
    async teardown() {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', onLeave);
      await save();
      await crepe?.destroy();
    },
  };
}

/* ---------- Routing ---------- */

async function route() {
  if (current) {
    const leaving = current;
    current = null;
    await leaving.teardown();
  }
  const match = /^#\/edit\/(.+)$/.exec(location.hash);
  if (match) await renderEditor(decodeURIComponent(match[1]));
  else await renderList();
}
window.addEventListener('hashchange', route);
route();
