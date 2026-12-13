import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { parseFrontmatter } from 'astro/markdown';
import { POSTS, changedPostFolders, git, listPosts } from '../blog.mjs';

const BLOCK = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/;
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.svg']);

export const versionOf = (source) => createHash('sha256').update(source).digest('hex').slice(0, 16);

export function splitPost(source) {
  const block = BLOCK.exec(source)?.[0];
  if (!block) throw new Error('This post has no frontmatter block.');
  return { block, body: source.slice(block.length).replace(/^(?:\r?\n)+/, '') };
}

export function joinPost(block, body) {
  const text = body.replace(/\s+$/, '');
  return text ? `${block}\n\n${text}\n` : `${block}\n`;
}

/** The date as written (YYYY-MM-DD part only), whatever YAML would parse it into. */
function rawDate(block) {
  const value = /^date:\s*(.*)$/m.exec(block)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2') ?? '';
  return value.slice(0, 10);
}

function scalar(value) {
  if (typeof value === 'boolean') return String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const plain = /^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u.test(value)
    && !/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(value)
    && !/^[\d.+-]/.test(value);
  // JSON strings are valid YAML strings, including Chinese text and punctuation.
  return plain ? value : JSON.stringify(value);
}

function field(key, value) {
  if (!Array.isArray(value)) return [`${key}: ${scalar(value)}`];
  return value.length ? [`${key}:`, ...value.map((item) => `- ${scalar(item)}`)] : [`${key}: []`];
}

/**
 * Rewrites only the given frontmatter keys, each including its list items or
 * continuation lines. Every other line (original_permalink, quoting, order) is
 * left byte for byte.
 */
export function setFields(source, fields) {
  const { block } = splitPost(source);
  const lines = block.split(/\r?\n/);
  const inner = lines.slice(1, -1);
  for (const [key, value] of Object.entries(fields)) {
    const start = inner.findIndex((line) => line.startsWith(`${key}:`));
    if (start === -1) {
      inner.push(...field(key, value));
      continue;
    }
    let end = start + 1;
    while (end < inner.length && /^(?:\s|-(?:\s|$))/.test(inner[end])) end++;
    inner.splice(start, end - start, ...field(key, value));
  }
  return ['---', ...inner, '---'].join('\n') + source.slice(block.length);
}

const stringList = (name, value) => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new Error(`${name} must be a list of text.`);
  return [...new Set(value.map((item) => item.trim()).filter(Boolean))];
};

/** Accepts only the fields the editor may change, in the shapes the content schema expects. */
export function validateFields(input) {
  const out = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (key === 'title') {
      if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw new Error('The title must be one non-empty line.');
      out.title = value.trim();
    } else if (key === 'date') {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
        throw new Error('The date must look like 2026-12-13.');
      }
      out.date = value;
    } else if (key === 'categories' || key === 'tags') {
      out[key] = stringList(key, value);
    } else if (key === 'ai_assisted') {
      if (typeof value !== 'boolean') throw new Error('ai_assisted must be true or false.');
      out.ai_assisted = value;
    } else {
      throw new Error(`The field "${key}" can't be edited here.`);
    }
  }
  return out;
}

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function fieldsOf(source) {
  const { block, body } = splitPost(source);
  const { frontmatter } = parseFrontmatter(source);
  return {
    body,
    fields: {
      title: typeof frontmatter.title === 'string' ? frontmatter.title : '',
      date: rawDate(block),
      categories: Array.isArray(frontmatter.categories) ? frontmatter.categories.map(String) : [],
      tags: Array.isArray(frontmatter.tags) ? frontmatter.tags.map(String) : [],
      ai_assisted: frontmatter.ai_assisted === true,
    },
    slug: typeof frontmatter.slug === 'string' ? frontmatter.slug : '',
  };
}

export async function findPost(repoRoot, folder) {
  const post = (await listPosts(repoRoot)).find((item) => item.folder === folder);
  if (!post) throw Object.assign(new Error('No such post.'), { status: 404 });
  return post;
}

async function publishedFolders(repoRoot) {
  // -z: otherwise Git escapes non-ASCII folder names (many old posts have Chinese ones).
  const out = await git(repoRoot, 'ls-tree', '-z', '-d', '--name-only', 'HEAD', `${POSTS}/`).catch(() => '');
  return new Set(out.split('\0').filter(Boolean).map((path) => path.split('/').pop()));
}

export async function readPost(repoRoot, folder) {
  const post = await findPost(repoRoot, folder);
  const source = await readFile(post.file, 'utf8');
  const { body, fields, slug } = fieldsOf(source);
  return { folder, slug: slug || folder, ...fields, body, version: versionOf(source), published: (await publishedFolders(repoRoot)).has(folder) };
}

/**
 * Saves edited fields and/or body. Refuses when the file changed on disk since
 * the editor loaded it (for example in another editor), so nothing is overwritten.
 */
export async function savePost(repoRoot, folder, { version, fields, body }) {
  const post = await findPost(repoRoot, folder);
  const source = await readFile(post.file, 'utf8');
  if (version !== versionOf(source)) {
    throw Object.assign(new Error('This post changed on disk since it was opened. Reload it before editing.'), { status: 409 });
  }
  const current = fieldsOf(source);
  let next = source;
  const changed = Object.fromEntries(Object.entries(validateFields(fields))
    .filter(([key, value]) => !sameValue(value, current.fields[key])));
  if (Object.keys(changed).length) next = setFields(next, changed);
  if (typeof body === 'string' && body.replace(/\s+$/, '') !== current.body.replace(/\s+$/, '')) {
    next = joinPost(splitPost(next).block, body);
  }
  if (next === source) return { version };
  parseFrontmatter(next); // Never write frontmatter that no longer parses.
  await writeFile(post.file, next);
  return { version: versionOf(next) };
}

export async function postSummaries(repoRoot) {
  const [posts, published, changed] = await Promise.all([
    listPosts(repoRoot), publishedFolders(repoRoot), changedPostFolders(repoRoot).then((list) => new Set(list)),
  ]);
  return Promise.all(posts.map(async (post) => {
    const source = await readFile(post.file, 'utf8');
    let ai = false;
    try {
      ai = parseFrontmatter(source).frontmatter.ai_assisted === true;
    } catch {
      // A half-written draft still shows up in the list.
    }
    const status = !published.has(post.folder) ? 'draft' : changed.has(post.folder) ? 'changed' : 'published';
    return { folder: post.folder, slug: post.slug, title: post.title, date: rawDate(BLOCK.exec(source)?.[0] ?? ''), ai, status };
  }));
}

function timestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function imageBaseName(original) {
  const stem = String(original ?? '').replace(/\.[^.]*$/, '').normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');
  return stem && !/^(?:image|img|blob|clipboard|untitled|pasted)$/.test(stem) ? stem : `image-${timestamp()}`;
}

/**
 * Stores an uploaded image next to the post. Everything except GIF is
 * re-encoded: EXIF (including GPS location) is dropped, the photo is rotated
 * upright, and the long edge is capped at 2000px. PNG and images with
 * transparency stay PNG; everything else becomes JPEG. Returns the file name.
 */
export async function saveImage(repoRoot, folder, originalName, buffer) {
  const post = await findPost(repoRoot, folder);
  const { default: sharp } = await import('sharp');
  let meta;
  try {
    meta = await sharp(buffer).metadata();
  } catch {
    throw Object.assign(new Error('That file is not an image this editor can read.'), { status: 415 });
  }
  let output = buffer;
  let ext = 'gif';
  if (meta.format !== 'gif') {
    const image = sharp(buffer).rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true });
    if (meta.format === 'png' || meta.hasAlpha) {
      output = await image.png({ compressionLevel: 9 }).toBuffer();
      ext = 'png';
    } else {
      output = await image.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
      ext = 'jpg';
    }
  }
  const dir = join(post.file, '..');
  const existing = new Set(await readdir(dir));
  const base = imageBaseName(originalName);
  let name = `${base}.${ext}`;
  for (let n = 2; existing.has(name); n++) name = `${base}-${n}.${ext}`;
  await writeFile(join(dir, name), output, { flag: 'wx' });
  return name;
}

/** Image files in the post folder that index.md no longer mentions; publishing would still upload them. */
export async function unusedImages(repoRoot, folder) {
  const post = await findPost(repoRoot, folder);
  const source = await readFile(post.file, 'utf8');
  const files = await readdir(join(post.file, '..'), { withFileTypes: true });
  return files.filter((entry) => entry.isFile() && IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase()))
    .map((entry) => entry.name)
    .filter((name) => !source.includes(name) && !source.includes(encodeURI(name)));
}

/** Every category and tag used by any post, most used first, so the editor can offer them. */
export async function taxonomy(repoRoot) {
  const counts = { categories: new Map(), tags: new Map() };
  for (const post of await listPosts(repoRoot)) {
    let frontmatter;
    try {
      ({ frontmatter } = parseFrontmatter(await readFile(post.file, 'utf8')));
    } catch {
      continue;
    }
    for (const key of ['categories', 'tags']) {
      for (const name of Array.isArray(frontmatter[key]) ? frontmatter[key] : []) {
        const value = String(name).trim();
        if (value) counts[key].set(value, (counts[key].get(value) ?? 0) + 1);
      }
    }
  }
  const sorted = (map) => [...map].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { categories: sorted(counts.categories), tags: sorted(counts.tags) };
}
