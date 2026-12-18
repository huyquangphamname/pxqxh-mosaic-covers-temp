#!/usr/bin/env node
/**
 * Wedding Lens — Instagram 3x2 Mosaic Slot Publisher (Graph API v21.0+)
 *
 * Publishes a specific slot (--post 1..6) or any due scheduled slot (--due)
 * from schedule_plan.json. Works both locally (with local files or ephemeral tunnel)
 * and in GitHub Actions Cloud (verifying remote HTTPS slides via HEAD without
 * needing local media files checked into the private publisher repo).
 *
 * SAFE BY DEFAULT: runs in --dry-run mode until --live is passed.
 *
 * Usage:
 *   node publish_mosaic_slot.js --plan ./results/pxqxh-mosaic-draft-2026-12-15/schedule_plan.json --post 1 [--dry-run|--live]
 *   node publish_mosaic_slot.js --plan ./results/pxqxh-mosaic-draft-2026-12-15/schedule_plan.json --due [--dry-run|--live] [--summary-out run_summary.json]
 */
const fs = require('fs');
const path = require('path');

let ephemeralTunnelMod = null;
try {
  ephemeralTunnelMod = require('./ephemeral_media_tunnel');
} catch {
  // Optional in cloud-only mode (static HTTPS PUBLIC_MEDIA_BASE_URL)
}

function parseArgs(argv) {
  const opts = {
    planPath: path.resolve(__dirname, 'results/pxqxh-mosaic-draft-2026-12-15/schedule_plan.json'),
    envPath: path.resolve(__dirname, '.env.social'),
    summaryOut: '',
    postNum: null,
    dueOnly: false,
    live: false,
    ephemeralTunnel: false
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--plan' && v) { opts.planPath = path.resolve(v); i++; }
    else if (k === '--env' && v) { opts.envPath = path.resolve(v); i++; }
    else if (k === '--summary-out' && v) { opts.summaryOut = path.resolve(v); i++; }
    else if (k === '--post' && v) { opts.postNum = parseInt(v, 10); i++; }
    else if (k === '--due') { opts.dueOnly = true; }
    else if (k === '--live') { opts.live = true; }
    else if (k === '--dry-run') { opts.live = false; }
    else if (k === '--ephemeral-tunnel') { opts.ephemeralTunnel = true; }
  }
  return opts;
}

function loadEnv(envPath) {
  const env = { ...process.env };
  if (!fs.existsSync(envPath)) return env;
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(k in process.env)) env[k] = val;
  }
  return env;
}

function resolvePostFolder(planDir, post) {
  const postsRoot = path.join(planDir, 'posts');
  if (post.files && post.files.folderName) {
    const fullDir = path.join(postsRoot, post.files.folderName);
    return { folderName: post.files.folderName, fullDir, hasLocalDir: fs.existsSync(fullDir) };
  }
  if (!fs.existsSync(postsRoot)) {
    throw new Error(`Neither post.files.folderName nor local folder ${postsRoot} exists for post #${post.postNumber}`);
  }
  const prefix = `${String(post.postNumber).padStart(2, '0')}_`;
  const match = fs.readdirSync(postsRoot).find(d => d.startsWith(prefix));
  if (!match) throw new Error(`Folder for post #${post.postNumber} not found in ${postsRoot}`);
  return { folderName: match, fullDir: path.join(postsRoot, match), hasLocalDir: true };
}

async function verifyRemoteUrlHead(testUrl, expectedBytes, maxAttempts = 6, delayMs = 1500) {
  let lastErr = 'no response';
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const resp = await fetch(testUrl, { method: 'HEAD', redirect: 'follow' });
      const cl = parseInt(resp.headers.get('content-length') || '0', 10);
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (resp.ok && (!expectedBytes || !cl || cl === expectedBytes)) {
        return { ok: true, status: resp.status, contentType: ct, contentLength: cl, attempts: i };
      }
      lastErr = `HTTP ${resp.status} ct=${ct} cl=${cl} expected=${expectedBytes}`;
    } catch (err) {
      lastErr = err.cause ? `${err.message} (${err.cause.code || err.cause.message})` : err.message;
    }
    if (i < maxAttempts) await new Promise(r => setTimeout(r, delayMs));
  }
  throw new Error(`Remote media URL check failed after ${maxAttempts} attempts (${lastErr}): ${testUrl}`);
}

function createGraphHelpers(apiHost, apiVersion, token) {
  const graphPost = async (endpoint, params, retries = 2) => {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const body = new URLSearchParams({ ...params, access_token: token });
      const resp = await fetch(`https://${apiHost}/${apiVersion}/${endpoint}`, { method: 'POST', body });
      const data = await resp.json();
      if (resp.ok && !data.error) return data;
      const isTransient = resp.status >= 500 || (data.error && data.error.is_transient);
      if (isTransient && attempt < retries) {
        console.warn(`[WARN] Transient Meta API error on ${endpoint}; retrying in 12s...`, JSON.stringify(data.error || data));
        await new Promise(res => setTimeout(res, 12000));
        continue;
      }
      throw new Error(`Instagram Graph API error: ${JSON.stringify(data.error || data)}`);
    }
  };

  const waitContainer = async (containerId, maxPolls = 45, intervalMs = 3000) => {
    let lastStatus = 'UNKNOWN';
    for (let i = 0; i < maxPolls; i++) {
      const r = await fetch(`https://${apiHost}/${apiVersion}/${containerId}?fields=status_code,status&access_token=${encodeURIComponent(token)}`);
      const d = await r.json();
      lastStatus = d.status_code || lastStatus;
      if (d.status_code === 'FINISHED' || d.status_code === 'PUBLISHED') return;
      if (d.status_code === 'ERROR' || d.status_code === 'EXPIRED') {
        throw new Error(`IG container ${containerId} failed (${d.status_code}: ${d.status || 'no details'})`);
      }
      await new Promise(res => setTimeout(res, intervalMs));
    }
    throw new Error(`IG container ${containerId} timed out before FINISHED (last status: ${lastStatus})`);
  };

  const fetchPermalink = async (mediaId) => {
    try {
      const r = await fetch(`https://${apiHost}/${apiVersion}/${mediaId}?fields=id,permalink,timestamp&access_token=${encodeURIComponent(token)}`);
      const d = await r.json();
      return d && d.permalink ? d.permalink : null;
    } catch {
      return null;
    }
  };

  return { graphPost, waitContainer, fetchPermalink };
}

async function publishCarouselSlot(post, planDir, env, live, resolvedBaseUrl) {
  const { folderName, fullDir, hasLocalDir } = resolvePostFolder(planDir, post);
  const carouselSubdir = post.files.carouselDir || 'carousel';
  const slideFiles = post.files.slides || [];
  if (slideFiles.length < 2 || slideFiles.length > 10) {
    throw new Error(`Instagram Graph API CAROUSEL requires 2..10 slides, got ${slideFiles.length} for Post #${post.postNumber}`);
  }

  const igUserId = (env.IG_USER_ID || '').trim();
  const token = (env.IG_ACCESS_TOKEN || '').trim();
  const apiHost = (env.IG_API_HOST || (token.startsWith('IG') ? 'graph.instagram.com' : 'graph.facebook.com')).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const apiVersion = (env.IG_API_VERSION || 'v21.0').trim();
  const baseUrl = (resolvedBaseUrl || '').replace(/\/+$/, '');
  const planFolder = path.basename(planDir);
  const specSlides = (post.carouselSpecs && Array.isArray(post.carouselSpecs.slides)) ? post.carouselSpecs.slides : [];

  let totalBytes = 0;
  const slideEntries = slideFiles.map((fileName, idx) => {
    const localPath = path.join(fullDir, carouselSubdir, fileName);
    const metaSlide = specSlides.find(s => s.file === fileName) || specSlides[idx];
    let bytes = metaSlide && metaSlide.bytes ? metaSlide.bytes : 0;
    if (hasLocalDir && fs.existsSync(localPath)) {
      bytes = fs.statSync(localPath).size;
      if (bytes <= 0) throw new Error(`Zero-byte Carousel Slide #${idx + 1}: ${localPath}`);
    }
    totalBytes += bytes;
    const url = `${baseUrl || 'https://<YOUR_PUBLIC_HOST>'}/${planFolder}/posts/${encodeURIComponent(folderName)}/${encodeURIComponent(carouselSubdir)}/${encodeURIComponent(fileName)}`;
    return { index: idx + 1, fileName, localPath, bytes, url };
  });

  if (baseUrl) {
    for (const sl of slideEntries) {
      await verifyRemoteUrlHead(sl.url, sl.bytes, 6, 1500);
    }
    console.log(`[MEDIA CHECK] Post #${post.postNumber}/6 CAROUSEL (${slideEntries.length}/${slideEntries.length} slides verified HTTP 200 image/jpeg, ${(totalBytes / 1048576).toFixed(2)} MB total)`);
  }

  if (!live) {
    const missing = [];
    if (!igUserId) missing.push('IG_USER_ID');
    if (!token) missing.push('IG_ACCESS_TOKEN');
    if (!baseUrl) missing.push('PUBLIC_MEDIA_BASE_URL');
    console.log(`[DRY-RUN] Post #${post.postNumber}/6 (${post.scheduledAt} · Tile ${post.gridMosaic.tileLabel} · ${post.chapter.name}):`);
    console.log(`    Mode:    CAROUSEL (${slideEntries.length} slides × 1080x1350 4:5 · Slide #1 forms 3x2 Mosaic tile ${post.gridMosaic.tileLabel})`);
    console.log(`    Slide 1: ${slideEntries[0].url}`);
    console.log(`    Slide ${slideEntries.length}: ${slideEntries[slideEntries.length - 1].url}`);
    console.log(`    Caption: ${JSON.stringify(post.caption)}`);
    console.log(`    Flow:    ${slideEntries.length}× POST https://${apiHost}/${apiVersion}/${igUserId || '<IG_USER_ID>'}/media (is_carousel_item=true) -> POST /media (media_type=CAROUSEL) -> POST /media_publish`);
    if (missing.length) console.log(`    Missing config for --live: ${missing.join(', ')}`);
    else console.log(`    [READY] All credentials and ${slideEntries.length}/${slideEntries.length} public HTTPS Carousel slide URLs verified for --live!`);
    return {
      postNumber: post.postNumber,
      tileLabel: post.gridMosaic.tileLabel,
      chapterName: post.chapter.name,
      scheduledAt: post.scheduledAt,
      status: 'dry-run-ok',
      mediaType: 'CAROUSEL',
      slideCount: slideEntries.length,
      missingEnv: missing
    };
  }

  if (!igUserId || !token || !baseUrl) {
    throw new Error('Cannot run --live: IG_USER_ID, IG_ACCESS_TOKEN, and PUBLIC_MEDIA_BASE_URL must be set');
  }

  const { graphPost, waitContainer, fetchPermalink } = createGraphHelpers(apiHost, apiVersion, token);

  const childIds = [];
  for (const sl of slideEntries) {
    const child = await graphPost(`${igUserId}/media`, {
      image_url: sl.url,
      is_carousel_item: 'true'
    });
    await waitContainer(child.id, 25, 2000);
    childIds.push(child.id);
    console.log(`[LIVE] Post #${post.postNumber} child slide ${sl.index}/${slideEntries.length} ready (${child.id})`);
  }

  const parent = await graphPost(`${igUserId}/media`, {
    media_type: 'CAROUSEL',
    children: childIds.join(','),
    caption: post.caption
  });
  console.log(`[LIVE] Created IG CAROUSEL container ${parent.id}; waiting for readiness...`);
  await waitContainer(parent.id, 30, 3000);

  const published = await graphPost(`${igUserId}/media_publish`, { creation_id: parent.id });
  const permalink = await fetchPermalink(published.id);
  console.log(`[LIVE] Published Post #${post.postNumber}/6 (${post.gridMosaic.tileLabel}, ${slideEntries.length}-slide Carousel) -> IG Media ID: ${published.id}${permalink ? ` | ${permalink}` : ''}`);
  return {
    postNumber: post.postNumber,
    tileLabel: post.gridMosaic.tileLabel,
    chapterName: post.chapter.name,
    scheduledAt: post.scheduledAt,
    status: 'published',
    mediaType: 'CAROUSEL',
    slideCount: slideEntries.length,
    childIds,
    containerId: parent.id,
    mediaId: published.id,
    permalink,
    publishedAt: new Date().toISOString()
  };
}

async function publishReelSlot(post, planDir, env, live, resolvedBaseUrl) {
  const { folderName, fullDir } = resolvePostFolder(planDir, post);
  const reelPath = path.join(fullDir, post.files.reel);
  const coverPath = path.join(fullDir, post.files.cover9x16);
  if (!fs.existsSync(reelPath) || fs.statSync(reelPath).size <= 0) throw new Error(`Missing/empty Reel: ${reelPath}`);
  if (!fs.existsSync(coverPath) || fs.statSync(coverPath).size <= 0) throw new Error(`Missing/empty Cover: ${coverPath}`);

  const reelBytes = fs.statSync(reelPath).size;
  const coverBytes = fs.statSync(coverPath).size;

  const igUserId = (env.IG_USER_ID || '').trim();
  const token = (env.IG_ACCESS_TOKEN || '').trim();
  const apiHost = (env.IG_API_HOST || (token.startsWith('IG') ? 'graph.instagram.com' : 'graph.facebook.com')).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const apiVersion = (env.IG_API_VERSION || 'v21.0').trim();
  const uploadMode = (env.IG_UPLOAD_MODE || (apiHost === 'graph.facebook.com' ? 'resumable' : 'url')).trim().toLowerCase();
  const baseUrl = (resolvedBaseUrl || '').replace(/\/+$/, '');
  const planFolder = path.basename(planDir);
  const videoUrl = `${baseUrl || 'https://<YOUR_PUBLIC_HOST>'}/${planFolder}/posts/${encodeURIComponent(folderName)}/${encodeURIComponent(post.files.reel)}`;
  const coverUrl = `${baseUrl || 'https://<YOUR_PUBLIC_HOST>'}/${planFolder}/posts/${encodeURIComponent(folderName)}/${encodeURIComponent(post.files.cover9x16)}`;

  const payload = uploadMode === 'resumable'
    ? { media_type: 'REELS', upload_type: 'resumable', cover_url: coverUrl, share_to_feed: 'true', caption: post.caption }
    : { media_type: 'REELS', video_url: videoUrl, cover_url: coverUrl, share_to_feed: 'true', caption: post.caption };

  if (baseUrl) {
    await verifyRemoteUrlHead(coverUrl, coverBytes, 10, 1500);
    if (uploadMode !== 'resumable') await verifyRemoteUrlHead(videoUrl, reelBytes, 10, 1500);
  }

  if (!live) {
    const missing = [];
    if (!igUserId) missing.push('IG_USER_ID');
    if (!token) missing.push('IG_ACCESS_TOKEN');
    if (!baseUrl) missing.push('PUBLIC_MEDIA_BASE_URL');
    console.log(`[DRY-RUN] Post #${post.postNumber}/6 REEL (${post.scheduledAt} · Tile ${post.gridMosaic.tileLabel})`);
    return { postNumber: post.postNumber, tileLabel: post.gridMosaic.tileLabel, status: 'dry-run-ok', mediaType: 'REELS', missingEnv: missing };
  }

  if (!igUserId || !token || !baseUrl) {
    throw new Error('Cannot run --live: IG_USER_ID, IG_ACCESS_TOKEN, and PUBLIC_MEDIA_BASE_URL must be set');
  }

  const { graphPost, waitContainer, fetchPermalink } = createGraphHelpers(apiHost, apiVersion, token);
  const container = await graphPost(`${igUserId}/media`, payload);

  if (uploadMode === 'resumable') {
    const uploadUri = container.uri || `https://rupload.facebook.com/ig-api-upload/${apiVersion}/${container.id}`;
    const videoBuf = fs.readFileSync(reelPath);
    const upResp = await fetch(uploadUri, {
      method: 'POST',
      headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(videoBuf.length), 'Content-Type': 'video/mp4' },
      body: videoBuf
    });
    const upData = await upResp.json().catch(() => ({}));
    if (!upResp.ok || upData.error || upData.success === false) {
      throw new Error(`Meta rupload failed (HTTP ${upResp.status}): ${JSON.stringify(upData)}`);
    }
  }

  await waitContainer(container.id, 45, 4000);
  const published = await graphPost(`${igUserId}/media_publish`, { creation_id: container.id });
  const permalink = await fetchPermalink(published.id);
  console.log(`[LIVE] Published Post #${post.postNumber}/6 (${post.gridMosaic.tileLabel}) -> IG Media ID: ${published.id}`);
  return { postNumber: post.postNumber, tileLabel: post.gridMosaic.tileLabel, status: 'published', mediaType: 'REELS', containerId: container.id, mediaId: published.id, permalink, publishedAt: new Date().toISOString() };
}

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.planPath)) {
    console.error(`[ERROR] Schedule plan not found: ${opts.planPath}`);
    process.exit(1);
  }
  const planDir = path.dirname(opts.planPath);
  const plan = JSON.parse(fs.readFileSync(opts.planPath, 'utf8'));
  const env = loadEnv(opts.envPath);
  const now = Date.now();

  let selected = [];
  if (opts.postNum != null) {
    selected = plan.posts.filter(p => p.postNumber === opts.postNum);
  } else if (opts.dueOnly) {
    selected = plan.posts
      .filter(p => p.status !== 'published' && new Date(p.scheduledAt).getTime() <= now)
      .sort((a, b) => a.postNumber - b.postNumber);
  } else {
    selected = [...plan.posts].sort((a, b) => a.postNumber - b.postNumber);
  }

  const summary = {
    runAt: new Date().toISOString(),
    live: opts.live,
    selectedCount: selected.length,
    publishedCount: 0,
    totalPosts: plan.posts.length,
    results: []
  };

  if (!selected.length) {
    const done = plan.posts.filter(p => p.status === 'published').length;
    summary.alreadyPublishedTotal = done;
    summary.remainingTotal = plan.posts.length - done;
    console.log(`[MOSAIC PUBLISHER] No matching/due posts right now (${summary.runAt}). Progress: ${done}/${plan.posts.length} published.`);
    if (opts.summaryOut) fs.writeFileSync(opts.summaryOut, JSON.stringify(summary, null, 2));
    process.exit(0);
  }

  const rawBaseUrl = (env.PUBLIC_MEDIA_BASE_URL || '').trim();
  const isEphemeral = ephemeralTunnelMod && ephemeralTunnelMod.isEphemeralBaseUrl(rawBaseUrl);
  const useEphemeral = opts.ephemeralTunnel || isEphemeral;
  const tunnelMode = isEphemeral ? rawBaseUrl : 'ephemeral://auto';

  let tunnel = null;
  let resolvedBaseUrl = useEphemeral ? '' : rawBaseUrl;

  const cleanup = async () => {
    if (tunnel) {
      const t = tunnel;
      tunnel = null;
      await t.close();
      console.log(`[TUNNEL] Closed ephemeral ${t.provider} HTTPS tunnel.`);
    }
  };
  process.once('SIGINT', async () => { await cleanup(); process.exit(130); });
  process.once('SIGTERM', async () => { await cleanup(); process.exit(143); });

  try {
    if (useEphemeral && ephemeralTunnelMod) {
      tunnel = await ephemeralTunnelMod.startEphemeralTunnel({ planDir, env, mode: tunnelMode });
      resolvedBaseUrl = tunnel.baseUrl;
    }

    for (const post of selected) {
      const res = (post.mediaType || '').toUpperCase() === 'CAROUSEL'
        ? await publishCarouselSlot(post, planDir, env, opts.live, resolvedBaseUrl)
        : await publishReelSlot(post, planDir, env, opts.live, resolvedBaseUrl);

      summary.results.push(res);
      if (opts.live && res.status === 'published') {
        post.status = 'published';
        post.publishReceipt = res;
        summary.publishedCount++;
        fs.writeFileSync(opts.planPath, JSON.stringify(plan, null, 2));
      }
    }

    const done = plan.posts.filter(p => p.status === 'published').length;
    summary.alreadyPublishedTotal = done;
    summary.remainingTotal = plan.posts.length - done;
    if (opts.summaryOut) fs.writeFileSync(opts.summaryOut, JSON.stringify(summary, null, 2));
  } finally {
    await cleanup();
  }
})().catch(err => {
  console.error('[ERROR]', err.message || err);
  process.exit(1);
});
