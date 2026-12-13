import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { createPost } from '../blog.mjs';
import { readPost, saveImage, savePost, setFields, taxonomy, unusedImages, validateFields } from './content.mjs';
import { startStudio } from './server.mjs';

const exec = promisify(execFile);
const POSTS = 'src/content/posts';

async function repo(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'blog-studio-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, POSTS), { recursive: true });
  await exec('git', ['init', '--quiet', '--initial-branch=main'], { cwd: root });
  await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'init'], { cwd: root });
  return root;
}

const legacy = `---
title: 'The New Titans: Stablecoins and Their Impact on Financial
  Systems in 2026'
slug: legacy-post
date: '2026-03-08T23:04:01.349297050Z'
categories:
- Old
tags: []
original_permalink: /archives/legacy-post
---

Body with  two spaces and <svg data-diagram></svg>
`;

test('setFields rewrites only the given keys, including folded and list values', () => {
  const next = setFields(legacy, { title: '新标题: 有冒号', categories: ['Random', 'a: b'], ai_assisted: true });
  assert.equal(next, `---
title: "新标题: 有冒号"
slug: legacy-post
date: '2026-03-08T23:04:01.349297050Z'
categories:
- Random
- "a: b"
tags: []
original_permalink: /archives/legacy-post
ai_assisted: true
---

Body with  two spaces and <svg data-diagram></svg>
`);
});

test('validateFields accepts only editable fields in schema shapes', () => {
  assert.deepEqual(validateFields({ title: ' T ', tags: [' a ', 'a', ''], date: '2026-12-13', ai_assisted: false }),
    { title: 'T', tags: ['a'], date: '2026-12-13', ai_assisted: false });
  assert.throws(() => validateFields({ slug: 'x' }), /can't be edited/);
  assert.throws(() => validateFields({ original_permalink: '/x' }), /can't be edited/);
  assert.throws(() => validateFields({ title: 'a\nb' }), /one non-empty line/);
  assert.throws(() => validateFields({ date: '2026-03-08T23:04:01Z' }), /date/);
  assert.throws(() => validateFields({ tags: 'a' }), /list/);
});

test('savePost leaves untouched fields byte for byte and refuses stale versions', async (t) => {
  const root = await repo(t);
  await mkdir(join(root, POSTS, 'legacy-post'));
  const file = join(root, POSTS, 'legacy-post', 'index.md');
  await writeFile(file, legacy);
  const post = await readPost(root, 'legacy-post');
  assert.equal(post.date, '2026-03-08');
  assert.equal(post.published, false);

  // Same values as on disk: nothing is written, even for the reformatted date.
  assert.deepEqual(await savePost(root, 'legacy-post', { version: post.version, fields: { title: post.title, date: post.date } }), { version: post.version });
  assert.equal(await readFile(file, 'utf8'), legacy);

  const { version } = await savePost(root, 'legacy-post', { version: post.version, fields: { tags: ['New'] }, body: 'Changed.\n' });
  const saved = await readFile(file, 'utf8');
  assert.match(saved, /^title: 'The New Titans: Stablecoins and Their Impact on Financial\n {2}Systems in 2026'$/m);
  assert.match(saved, /^tags:\n- New$/m);
  assert.match(saved, /original_permalink: \/archives\/legacy-post\n---\n\nChanged\.\n$/);

  await assert.rejects(savePost(root, 'legacy-post', { version: post.version, body: 'Lost?' }), { status: 409 });
  await writeFile(file, saved.replace('Changed.', 'Edited elsewhere.'));
  await assert.rejects(savePost(root, 'legacy-post', { version, body: 'Lost?' }), { status: 409 });
});

test('uploaded photos lose EXIF, are rotated and capped at 2000px, and get unique names', async (t) => {
  const root = await repo(t);
  await createPost(root, 'Photos', 'photos');
  const photo = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#c84' } })
    .jpeg().withExif({ IFD0: { Make: 'TestCam' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '31/1 14/1 0/1' } }).toBuffer();
  assert.ok((await sharp(photo).metadata()).exif);

  assert.equal(await saveImage(root, 'photos', 'IMG_2041.HEIC', photo), 'img-2041.jpg');
  assert.equal(await saveImage(root, 'photos', 'IMG_2041.jpg', photo), 'img-2041-2.jpg');
  const stored = await sharp(join(root, POSTS, 'photos', 'img-2041.jpg')).metadata();
  assert.equal(stored.width, 2000);
  assert.equal(stored.exif, undefined);

  const shot = await sharp({ create: { width: 300, height: 200, channels: 4, background: '#0000' } }).png().toBuffer();
  assert.match(await saveImage(root, 'photos', 'image.png', shot), /^image-\d{8}-\d{6}\.png$/);
  await assert.rejects(saveImage(root, 'photos', 'notes.png', Buffer.from('not an image')), { status: 415 });
  await assert.rejects(saveImage(root, 'missing', 'a.png', shot), { status: 404 });

  const file = join(root, POSTS, 'photos', 'index.md');
  await writeFile(file, `${await readFile(file, 'utf8')}![](./img-2041.jpg)\n`);
  const unused = await unusedImages(root, 'photos');
  assert.equal(unused.length, 2);
  assert.ok(unused.includes('img-2041-2.jpg') && !unused.includes('img-2041.jpg'));
});

test('taxonomy lists every category and tag, most used first', async (t) => {
  const root = await repo(t);
  const post = (slug, categories, tags) => mkdir(join(root, POSTS, slug))
    .then(() => writeFile(join(root, POSTS, slug, 'index.md'), `---\ntitle: ${slug}\nslug: ${slug}\ndate: 2026-01-01\ncategories: [${categories}]\ntags: [${tags}]\n---\n`));
  await post('a', 'Notes', 'Java, AWS');
  await post('b', 'Notes, Random', 'AWS');
  await mkdir(join(root, POSTS, 'broken'));
  await writeFile(join(root, POSTS, 'broken', 'index.md'), '---\ntitle: [unclosed\n---\n');
  assert.deepEqual(await taxonomy(root), {
    categories: [{ name: 'Notes', count: 2 }, { name: 'Random', count: 1 }],
    tags: [{ name: 'AWS', count: 2 }, { name: 'Java', count: 1 }],
  });
});

function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the studio needs the one-time link, its own Host, and same-origin writes', async (t) => {
  const root = await repo(t);
  await createPost(root, 'Hello', 'hello');
  const studio = await startStudio(root, { open: false, port: 0, quiet: true });
  t.after(() => studio.close());
  const { port } = studio;
  const token = new URL(studio.link).searchParams.get('t');

  assert.equal((await call(port, '/api/posts')).status, 403);
  assert.equal((await call(port, `/?t=${token}`, { headers: { Host: `attacker.example:${port}` } })).status, 403);
  assert.equal((await call(port, '/?t=wrong')).status, 403);

  const login = await call(port, `/?t=${token}`);
  assert.equal(login.status, 303);
  assert.match(login.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  const cookie = login.headers['set-cookie'][0].split(';')[0];

  const list = await call(port, '/api/posts', { headers: { Cookie: cookie } });
  assert.equal(list.status, 200);
  assert.equal(JSON.parse(list.text)[0].status, 'draft');

  const write = { method: 'POST', body: JSON.stringify({ title: 'X', slug: 'x-post' }) };
  const json = { Cookie: cookie, 'Content-Type': 'application/json' };
  assert.equal((await call(port, '/api/posts', { ...write, headers: json })).status, 403);
  assert.equal((await call(port, '/api/posts', { ...write, headers: { ...json, 'X-Studio': '1', Origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await call(port, '/api/posts', { ...write, headers: { ...json, 'X-Studio': '1', Origin: `http://127.0.0.1:${port}` } })).status, 201);
  assert.deepEqual((await readdir(join(root, POSTS))).sort(), ['hello', 'x-post']);

  for (const path of ['/files/hello/..%2Findex.md', '/files/hello/index.md', '/files/..%2F..%2F.git/config.png']) {
    assert.equal((await call(port, path, { headers: { Cookie: cookie } })).status, 404, path);
  }
});
