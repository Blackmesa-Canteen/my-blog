import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cancelPublish, createPost, finishPublish, preparePublish, syncCheckout,
} from '../blog.mjs';
import {
  IMAGE_EXTENSIONS, findPost, postSummaries, readPost, saveImage, savePost, taxonomy, unusedImages,
} from './content.mjs';

const STUDIO_DIR = fileURLToPath(new URL('.', import.meta.url));
const TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.avif': 'image/avif', '.svg': 'image/svg+xml',
};
const MAX_JSON = 5 * 1024 * 1024;
const MAX_IMAGE = 40 * 1024 * 1024;
const PLAN_TTL = 15 * 60 * 1000;

const fail = (status, message) => Object.assign(new Error(message), { status });

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(fail(413, 'The upload is too large.'));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw fail(415, 'Expected JSON.');
  try {
    return JSON.parse((await readBody(req, MAX_JSON)).toString('utf8') || '{}');
  } catch (error) {
    if (error.status) throw error;
    throw fail(400, 'The request body is not valid JSON.');
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return undefined;
}

function openBrowser(url) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The URL is printed anyway.
  }
}

async function devServerUp() {
  try {
    await fetch('http://localhost:4321/', { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

/** Starts `astro dev --background` if nothing answers on 4321, and waits for it. */
async function ensureDevServer(repoRoot) {
  if (await devServerUp()) return;
  await new Promise((resolve, reject) => {
    const child = spawn(join(repoRoot, 'node_modules/.bin/astro'), ['dev', '--background'], { cwd: repoRoot, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', resolve);
  });
  for (let i = 0; i < 60; i++) {
    if (await devServerUp()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw fail(504, 'The preview server did not start. Check it with "npx astro dev logs".');
}

/**
 * The local writing studio. It listens on 127.0.0.1 only and every request
 * needs a cookie that is set from the one-time link printed on start, so
 * other websites open in the browser can't read or change posts: the cookie
 * is SameSite=Strict, the Host header must be this server (blocks DNS
 * rebinding), and writes also need a custom header and a matching Origin.
 */
export async function startStudio(repoRoot, { open = true, port: preferred = 4400, quiet = false } = {}) {
  const token = randomBytes(24).toString('base64url');
  const { createServer: createVite } = await import('vite');
  const vite = await createVite({
    configFile: false,
    root: STUDIO_DIR,
    cacheDir: join(repoRoot, 'node_modules/.vite-studio'),
    logLevel: 'warn',
    appType: 'spa',
    // Crepe uses Vue internally; defining its build flags silences a console warning.
    define: { __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
    server: {
      middlewareMode: true,
      hmr: false,
      // Only the studio's own files and dependencies, never the rest of the repo.
      fs: { strict: true, allow: [STUDIO_DIR, join(repoRoot, 'node_modules')] },
    },
  });

  const plans = new Map();
  let busy = false;
  const exclusive = async (task) => {
    if (busy) throw fail(409, 'Another publish or sync is still running.');
    busy = true;
    try {
      return await task();
    } finally {
      busy = false;
    }
  };
  const dropPlan = async (id) => {
    const entry = plans.get(id);
    if (!entry) return;
    plans.delete(id);
    clearTimeout(entry.timer);
    await cancelPublish(repoRoot, entry.plan);
  };

  let port = preferred;
  let cookieName = '';

  async function api(req, res, url) {
    const method = req.method ?? 'GET';
    if (method !== 'GET') {
      // A custom header forces a CORS preflight that this server never approves.
      if (req.headers['x-studio'] !== '1') throw fail(403, 'Missing studio header.');
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) throw fail(403, 'Wrong origin.');
    }
    const path = url.pathname.slice('/api'.length);
    let match;

    if (path === '/posts' && method === 'GET') return sendJson(res, 200, await postSummaries(repoRoot));
    if (path === '/taxonomy' && method === 'GET') return sendJson(res, 200, await taxonomy(repoRoot));
    if (path === '/posts' && method === 'POST') {
      const { title, slug } = await readJson(req);
      await createPost(repoRoot, String(title ?? ''), String(slug ?? ''));
      return sendJson(res, 201, { folder: slug });
    }
    if (path === '/sync' && method === 'POST') {
      return sendJson(res, 200, await exclusive(() => syncCheckout(repoRoot)));
    }
    if ((match = /^\/publish\/([\w-]+)$/.exec(path)) && method === 'POST') {
      const entry = plans.get(match[1]);
      if (!entry) throw fail(404, 'This publish expired. Start it again.');
      const { confirm, autoMerge = true } = await readJson(req);
      if (!confirm) {
        await dropPlan(match[1]);
        return sendJson(res, 200, { cancelled: true });
      }
      plans.delete(match[1]);
      clearTimeout(entry.timer);
      const prUrl = await exclusive(() => finishPublish(repoRoot, entry.plan, {
        autoMerge: Boolean(autoMerge), body: 'Published with the writing studio (`npm run blog -- studio`).',
      }));
      return sendJson(res, 200, { url: prUrl, autoMerge: Boolean(autoMerge) });
    }

    if (!(match = /^\/posts\/([^/]+)(\/.*)?$/.exec(path))) throw fail(404, 'Not found.');
    const folder = decodeURIComponent(match[1]);
    const rest = match[2] ?? '';

    if (!rest && method === 'GET') return sendJson(res, 200, await readPost(repoRoot, folder));
    if (!rest && method === 'PUT') return sendJson(res, 200, await savePost(repoRoot, folder, await readJson(req)));
    if (!rest && method === 'DELETE') {
      const post = await readPost(repoRoot, folder);
      if (post.published) throw fail(409, 'Only unpublished drafts can be deleted here.');
      await rm(join((await findPost(repoRoot, folder)).file, '..'), { recursive: true });
      return sendJson(res, 200, { deleted: folder });
    }
    if (rest === '/images' && method === 'POST') {
      const name = decodeURIComponent(String(req.headers['x-file-name'] ?? ''));
      const file = await saveImage(repoRoot, folder, name, await readBody(req, MAX_IMAGE));
      return sendJson(res, 201, { src: `./${file}` });
    }
    if (rest === '/unused-images' && method === 'GET') return sendJson(res, 200, await unusedImages(repoRoot, folder));
    if (rest === '/preview' && method === 'POST') {
      const post = await readPost(repoRoot, folder);
      await ensureDevServer(repoRoot);
      return sendJson(res, 200, { url: `http://localhost:4321/posts/${encodeURIComponent(post.slug)}/` });
    }
    if (rest === '/publish' && method === 'POST') {
      const { useToday = false, deleteImages = [] } = await readJson(req);
      const unused = new Set(await unusedImages(repoRoot, folder));
      const dir = join((await findPost(repoRoot, folder)).file, '..');
      for (const name of deleteImages) {
        if (unused.has(name)) await rm(join(dir, name));
      }
      const post = await findPost(repoRoot, folder);
      const plan = await exclusive(() => preparePublish(repoRoot, post, { useToday: async () => Boolean(useToday) }));
      if (!plan.snapshot) return sendJson(res, 200, { nothing: true, branch: plan.branch, update: plan.update });
      const id = randomBytes(8).toString('hex');
      plans.set(id, { plan, timer: setTimeout(() => dropPlan(id), PLAN_TTL) });
      return sendJson(res, 200, {
        id, branch: plan.branch, message: plan.message, files: plan.snapshot.files, openPr: plan.openPr?.url ?? null,
      });
    }
    throw fail(404, 'Not found.');
  }

  async function serveFile(res, url) {
    const [, , folderPart, namePart] = url.pathname.split('/');
    const folder = decodeURIComponent(folderPart ?? '');
    const name = decodeURIComponent(namePart ?? '');
    const type = TYPES[extname(name).toLowerCase()];
    if (!type || !IMAGE_EXTENSIONS.has(extname(name).toLowerCase()) || name.startsWith('.') || /[/\\]/.test(name)) {
      throw fail(404, 'Not found.');
    }
    const file = join((await findPost(repoRoot, folder)).file, '..', name);
    if (!(await stat(file).catch(() => null))?.isFile()) throw fail(404, 'Not found.');
    res.writeHead(200, {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      // An SVG opened directly must not run scripts with the studio's access.
      ...(type === 'image/svg+xml' ? { 'Content-Security-Policy': 'sandbox' } : {}),
    });
    createReadStream(file).pipe(res);
  }

  async function handle(req, res) {
    const host = req.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      res.writeHead(403).end('Forbidden host.');
      return;
    }
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    const url = new URL(req.url ?? '/', `http://${host}`);

    if (url.searchParams.has('t')) {
      if (!sameSecret(url.searchParams.get('t'), token)) {
        res.writeHead(403).end('This link is not valid. Use the one printed by "npm run blog -- studio".');
        return;
      }
      res.writeHead(303, {
        'Set-Cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`,
        Location: '/',
      }).end();
      return;
    }
    if (!sameSecret(cookie(req, cookieName), token)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end('Open the studio with the link printed by "npm run blog -- studio".');
      return;
    }
    if (url.pathname.startsWith('/api/')) return api(req, res, url);
    if (url.pathname.startsWith('/files/')) return serveFile(res, url);
    vite.middlewares(req, res, () => res.writeHead(404).end('Not found.'));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status === 500) console.error(error);
      if (!res.headersSent) sendJson(res, status, { error: error.message });
      else res.end();
    });
  });
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || port === 0 || port > preferred + 20) throw error;
      port++;
    }
  }
  port = server.address().port;
  cookieName = `blog_studio_${port}`;

  const link = `http://127.0.0.1:${port}/?t=${token}`;
  const close = async () => {
    await Promise.all([...plans.keys()].map(dropPlan));
    await vite.close();
    await new Promise((resolve) => server.close(resolve));
  };
  if (!quiet) {
    console.log(`Writing studio: ${link}\nOnly this computer can reach it. Press Ctrl+C to stop.`);
    const stop = () => close().finally(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
  if (open) openBrowser(link);
  return { port, link, close };
}
