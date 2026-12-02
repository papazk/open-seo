// Safe self-host release script for OpenSEO (preserves all 45+ live Cloudflare bindings,
// secrets via type:'inherit', Workflows, Durable Objects, and automation observer wrapper).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const account = '04642f79dc550338a6680c6600b38695';
const dbId = '436f7cf5-de7b-437d-b716-95b2dd4874a3';
const blakePath =
  process.env.PAPAZ_BLAKE_PACKAGE ||
  '/Users/kirilpapaz/Downloads/neon local seo/directory-platform/node_modules/blake3-wasm';
const token =
  process.env.CLOUDFLARE_API_TOKEN ||
  fs
    .readFileSync(path.join(os.homedir(), '.wrangler/config/default.toml'), 'utf8')
    .match(/^oauth_token\s*=\s*"([^"]+)"/m)?.[1];
assert.ok(token, 'Cloudflare token or Wrangler OAuth required');

async function cf(suffix, method = 'GET', body = undefined, auth = token) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${suffix}`, {
    method,
    headers: {
      Authorization: `Bearer ${auth}`,
      ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(90000),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(`Cloudflare ${method} ${suffix} -> ${res.status}: ${JSON.stringify(data.errors || data)}`);
  }
  return data.result;
}

function walkFiles(dir) {
  return fs.readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    return fs.statSync(full).isDirectory() ? walkFiles(full) : full;
  });
}

async function backupD1() {
  const outDir = '/Users/kirilpapaz/.gemini/antigravity/brain/15a2c7b7-6faf-42a7-b712-9249611ba461/scratch';
  fs.mkdirSync(outDir, { recursive: true });
  let poll = await cf(`/d1/database/${dbId}/export`, 'POST', { output_format: 'polling' });
  for (let i = 0; i < 20 && poll.status !== 'complete'; i++) {
    await new Promise(r => setTimeout(r, 1500));
    poll = await cf(`/d1/database/${dbId}/export`, 'POST', {
      output_format: 'polling',
      current_bookmark: poll.at_bookmark,
    });
  }
  if (poll.result?.signed_url) {
    const sqlText = await (await fetch(poll.result.signed_url)).text();
    const outPath = path.join(outDir, `open-seo-db-backup-${new Date().toISOString().slice(0, 10)}.sql`);
    fs.writeFileSync(outPath, sqlText, { mode: 0o600 });
    console.log('D1 backup saved:', outPath, 'bytes:', sqlText.length);
  }
}

async function applyMigrations() {
  const existingRes = await cf(`/d1/database/${dbId}/query`, 'POST', {
    sql: 'SELECT id, name FROM d1_migrations ORDER BY id ASC;',
  });
  const appliedRows = existingRes[0]?.results || [];
  const appliedNames = new Set(appliedRows.map(r => r.name));
  let maxIdNum = appliedRows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);

  const migDir = path.resolve('drizzle/sqlite');
  const files = fs
    .readdirSync(migDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  let count = 0;
  for (const file of files) {
    if (appliedNames.has(file)) continue;
    const raw = fs.readFileSync(path.join(migDir, file), 'utf8');
    const statements = raw
      .split('--> statement-breakpoint')
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => s.replace(/^PRAGMA\s+foreign_keys\s*=\s*(OFF|ON)\s*;?/gim, '').trim())
      .filter(Boolean);

    for (const stmt of statements) {
      await cf(`/d1/database/${dbId}/query`, 'POST', { sql: stmt });
    }
    maxIdNum += 1;
    const paddedId = String(maxIdNum).padStart(5, '0');
    const appliedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
    await cf(`/d1/database/${dbId}/query`, 'POST', {
      sql: 'INSERT INTO d1_migrations (id, name, applied_at) VALUES (?, ?, ?);',
      params: [paddedId, file, appliedAt],
    });
    count++;
    console.log(`Applied migration ${paddedId}: ${file}`);
  }
  console.log(`D1 migrations complete: ${count} newly applied.`);
}

async function deployWorker(workerName, serverDir, clientDir = null) {
  const deps = await cf(`/workers/scripts/${workerName}/deployments`);
  const baseId = deps.deployments[0].versions[0].version_id;
  const base = await cf(`/workers/workers/${workerName}/versions/${baseId}?include=modules`);

  const serverFiles = walkFiles(serverDir).filter(f => /\.(m?js|wasm)$/.test(f));
  const modules = serverFiles.map(full => {
    const rel = path.relative(serverDir, full).split(path.sep).join('/');
    const bytes = fs.readFileSync(full);
    const contentType = full.endsWith('.wasm')
      ? 'application/wasm'
      : 'application/javascript+module';
    return {
      name: rel,
      content_type: contentType,
      content_base64: bytes.toString('base64'),
    };
  });

  // Preserve all automation wrapper modules on open-seo-selfhost if present
  let mainModule = 'index.js';
  const automationMods = base.modules.filter(m => /automation/i.test(m.name));
  if (automationMods.length && base.main_module === 'automation-observed-entry.mjs') {
    modules.push(...automationMods);
    mainModule = 'automation-observed-entry.mjs';
  }

  let assetsPayload = undefined;
  if (clientDir) {
    const require = createRequire(import.meta.url);
    const blake = require(blakePath);
    const ignoreNames = new Set(['.assetsignore']);
    const clientFiles = walkFiles(clientDir)
      .filter(p => !ignoreNames.has(path.basename(p)))
      .map(p => {
        const bytes = fs.readFileSync(p);
        return {
          path: '/' + path.relative(clientDir, p).split(path.sep).join('/'),
          bytes,
          hash: blake
            .hash(bytes.toString('base64') + path.extname(p).slice(1))
            .toString('hex')
            .slice(0, 32),
        };
      });

    const session = await cf(`/workers/scripts/${workerName}/assets-upload-session`, 'POST', {
      manifest: Object.fromEntries(clientFiles.map(f => [f.path, { hash: f.hash, size: f.bytes.length }])),
    });
    let jwt = session.jwt;
    const mimeMap = {
      '.js': 'application/javascript',
      '.mjs': 'application/javascript',
      '.css': 'text/css',
      '.html': 'text/html',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.webp': 'image/webp',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.json': 'application/json',
      '.webmanifest': 'application/manifest+json',
      '.txt': 'text/plain',
    };
    for (const bucket of session.buckets || []) {
      const form = new FormData();
      for (const hash of bucket) {
        const f = clientFiles.find(x => x.hash === hash);
        assert.ok(f, `Missing file for hash ${hash}`);
        const mime = mimeMap[path.extname(f.path)] || 'application/octet-stream';
        form.append(hash, new File([f.bytes.toString('base64')], hash, { type: mime }), hash);
      }
      const up = await cf('/workers/assets/upload?base64=true', 'POST', form, session.jwt);
      if (up.jwt) jwt = up.jwt;
    }
    assetsPayload = { config: base.assets?.config || {}, jwt };
    console.log(`${workerName}: uploaded ${clientFiles.length} static assets`);
  }

  const body = {
    modules,
    main_module: mainModule,
    bindings: base.bindings.map(b =>
      b.type === 'secret_text' ? { name: b.name, type: 'inherit', version_id: base.id } : b,
    ),
    ...(assetsPayload ? { assets: assetsPayload } : {}),
    annotations: { 'workers/message': 'Upgrade OpenSEO selfhost to v0.1.33' },
    compatibility_date: base.compatibility_date,
    compatibility_flags: base.compatibility_flags,
    usage_model: base.usage_model,
    ...(base.migration_tag ? { migrations: { old_tag: base.migration_tag, new_tag: base.migration_tag, steps: [] } } : {}),
  };

  const version = await cf(`/workers/workers/${workerName}/versions?deploy=false`, 'POST', body);
  await cf(`/workers/scripts/${workerName}/deployments`, 'POST', {
    strategy: 'percentage',
    versions: [{ version_id: version.id, percentage: 100 }],
    annotations: { 'workers/message': 'Upgrade OpenSEO selfhost to v0.1.33' },
  });
  console.log(`${workerName}: deployed version ${version.id} (rollback: ${base.id})`);
}

const step = process.argv[2] || 'all';
if (step === 'backup' || step === 'all') await backupD1();
if (step === 'migrate' || step === 'all') await applyMigrations();
if (step === 'deploy' || step === 'all') {
  await deployWorker('open-seo-selfhost-audit', path.resolve('dist/open_seo_audit'), null);
  await deployWorker('open-seo-selfhost', path.resolve('dist/server'), path.resolve('dist/client'));
}
