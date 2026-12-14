#!/usr/bin/env node
/**
 * Small square thumbnails for the blog index on hypnotize.works.
 *
 * For every R2 photo a post links to (and every video's poster), make sure
 * `<name>-thumb400.webp` sits beside it on R2: THUMB_SIZE px square, cropped from
 * the centre. The site's post list shows that instead of the full photo, and
 * falls back to the full photo while a thumbnail doesn't exist yet.
 *
 * Photos reach R2 three ways (Image Upload Toolkit on the desktop,
 * process-media.mjs from the phone, r2-media.sh for videos), so this runs
 * after all of them: in CI on every push, and by hand for a backfill.
 * Existing thumbnails are skipped, so a run with nothing new only does HEADs.
 *
 * Env: R2_KEY, R2_SECRET, R2_ENDPOINT, R2_BUCKET, R2_PUBLIC. On the Mac they
 * fall back to the Image Upload Toolkit config, like r2-media.sh.
 * Flags: --dry-run (list what would be made, upload nothing).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const VAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const POSTS_DIR = join(VAULT_ROOT, 'Blogs');
const R2_CONFIG = join(VAULT_ROOT, '.obsidian/plugins/image-upload-toolkit/data.json');

// The list shows them at about 90 CSS px; this covers 3x screens with room to
// spare. Changing the look means a new suffix too: Cloudflare and browsers
// keep serving a cached thumbnail under its old name.
const THUMB_SIZE = 400;
const WEBP_QUALITY = 88;
const THUMB_SUFFIX = '-thumb400.webp';
const ANY_THUMB = /-thumb\d*\.webp$/;

const PHOTO_URL = /\.(jpe?g|png|webp|gif|avif)$/i;
const VIDEO_URL = /\.(mp4|webm|mov|m4v)$/i;
const ANY_URL = /https?:\/\/[^\s"')<>|]+/g;

const dryRun = process.argv.includes('--dry-run');

async function main() {
  const r2 = loadR2Settings();
  const sources = new Set();
  for (const notePath of listMarkdownFiles(POSTS_DIR)) {
    for (const url of thumbnailSources(readFileSync(notePath, 'utf8'), r2.publicUrl)) {
      sources.add(url);
    }
  }

  let made = 0;
  for (const sourceUrl of sources) {
    const thumbUrl = thumbUrlFor(sourceUrl);
    if (await exists(thumbUrl)) {
      continue;
    }
    console.log(`make-thumbs: ${decodeURIComponent(thumbUrl.slice(r2.publicUrl.length + 1))}`);
    if (!dryRun) {
      await makeThumb(sourceUrl, thumbUrl, r2);
    }
    made += 1;
  }
  console.log(`make-thumbs: ${made} made, ${sources.size - made} already there`);
}

// ── which photos ───────────────────────────────────────────────────────────

function listMarkdownFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'inbox' && entry.name !== 'assets') {
        files.push(...listMarkdownFiles(fullPath));
      }
    } else if (entry.name.endsWith('.md')) {
      files.push(fullPath);
    }
  }
  return files;
}

/** Our own R2 photos in a note, with each video standing in as its poster. */
function thumbnailSources(note, publicUrl) {
  const urls = [];
  for (const [url] of note.matchAll(ANY_URL)) {
    const bare = url.split(/[?#]/)[0];
    if (!bare.startsWith(`${publicUrl}/`) || ANY_THUMB.test(bare)) {
      continue;
    }
    if (VIDEO_URL.test(bare)) {
      urls.push(bare.replace(VIDEO_URL, '-poster.webp'));
    } else if (PHOTO_URL.test(bare)) {
      urls.push(bare);
    }
  }
  return urls;
}

/** Same rule as thumbUrlFor in the site's src/blog/lib/media.mjs. */
function thumbUrlFor(url) {
  return url.replace(/\.[^./]+$/, THUMB_SUFFIX);
}

async function exists(url) {
  const response = await fetch(url, { method: 'HEAD' });
  return response.ok;
}

// ── making one ─────────────────────────────────────────────────────────────

async function makeThumb(sourceUrl, thumbUrl, r2) {
  const response = await fetch(sourceUrl);
  if (!response.ok) {
    console.warn(`make-thumbs: skipping ${sourceUrl} (${response.status})`);
    return;
  }
  const thumb = await sharp(Buffer.from(await response.arrayBuffer()), { animated: false })
    .rotate()
    .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'cover' })
    // full-resolution colour: the default halves it, which smears edges
    .webp({ quality: WEBP_QUALITY, smartSubsample: true, effort: 6 })
    .toBuffer();
  const workDir = mkdtempSync(join(tmpdir(), 'make-thumbs-'));
  try {
    const thumbPath = join(workDir, 'thumb.webp');
    writeFileSync(thumbPath, thumb);
    uploadToR2(thumbPath, decodeURIComponent(thumbUrl.slice(r2.publicUrl.length + 1)), r2);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function uploadToR2(localPath, key, r2) {
  execFileSync('aws', [
    's3', 'cp', localPath, `s3://${r2.bucket}/${key}`,
    '--endpoint-url', r2.endpoint,
    '--content-type', 'image/webp',
    '--only-show-errors',
  ], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      AWS_ACCESS_KEY_ID: r2.key,
      AWS_SECRET_ACCESS_KEY: r2.secret,
      AWS_DEFAULT_REGION: 'auto',
      AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
    },
  });
}

// ── settings ───────────────────────────────────────────────────────────────

function loadR2Settings() {
  const { R2_KEY, R2_SECRET, R2_ENDPOINT, R2_BUCKET, R2_PUBLIC } = process.env;
  if (R2_KEY && R2_SECRET && R2_ENDPOINT && R2_BUCKET && R2_PUBLIC) {
    return { key: R2_KEY, secret: R2_SECRET, endpoint: R2_ENDPOINT, bucket: R2_BUCKET, publicUrl: R2_PUBLIC.replace(/\/$/, '') };
  }
  if (!existsSync(R2_CONFIG)) {
    throw new Error('make-thumbs: set R2_KEY, R2_SECRET, R2_ENDPOINT, R2_BUCKET, R2_PUBLIC');
  }
  const setting = JSON.parse(readFileSync(R2_CONFIG, 'utf8')).r2Setting;
  return {
    key: setting.accessKeyId,
    secret: setting.secretAccessKey,
    endpoint: setting.endpoint,
    bucket: setting.bucketName,
    publicUrl: setting.customDomainName.replace(/\/$/, ''),
  };
}

await main();
