#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');

const failed = process.argv.includes('--failed');
const issueNum = process.env.TRACKING_ISSUE || '1';

function postIssueComment(body) {
  try {
    execFileSync('gh', ['issue', 'comment', issueNum, '--body', body], { stdio: 'inherit' });
  } catch (err) {
    console.warn('[WARN] Could not post comment to Tracking Issue:', err.message);
  }
}

if (failed) {
  const runUrl = `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  const body = [
    `⚠️ **@pxqxh Mosaic Publisher FAILED** at \`${new Date().toISOString()}\` (event: \`${process.env.GITHUB_EVENT_NAME || 'unknown'}\`).`,
    '',
    `Inspect run logs on your phone: ${runUrl}`,
    '',
    '*(The automatic +19m safety retry will re-attempt if this was a transient network/Meta error.)*'
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body + '\n');
  postIssueComment(body);
  process.exit(0);
}

if (!fs.existsSync('run_summary.json')) {
  console.log('No run_summary.json produced.');
  process.exit(0);
}

const s = JSON.parse(fs.readFileSync('run_summary.json', 'utf8'));
const lines = [
  `### @pxqxh 3×2 Mosaic Run (${s.live ? 'LIVE' : 'DRY-RUN'})`,
  `- **Run At (UTC):** \`${s.runAt}\``,
  `- **Progress:** \`${s.alreadyPublishedTotal}/${s.totalPosts}\` published (\`${s.remainingTotal}\` remaining)`
];

if (!s.results || s.results.length === 0) {
  lines.push('- **Status:** No posts were due right now (idempotent no-op).');
} else {
  for (const r of s.results) {
    if (r.status === 'published') {
      lines.push(`- ✅ **Post #${r.postNumber}/6 (${r.tileLabel} · ${r.chapterName}) PUBLISHED!**`);
      lines.push(`  - IG Media ID: \`${r.mediaId}\``);
      if (r.permalink) lines.push(`  - Direct Instagram Link: ${r.permalink}`);
      lines.push(`  - Slides: ${r.slideCount} × 1080×1350 (4:5) Continuous Swipe-Left Carousel`);
    } else {
      lines.push(`- 🧪 **Post #${r.postNumber}/6 (${r.tileLabel} · ${r.chapterName}) DRY-RUN OK** (${r.slideCount}/10 slides verified HTTP 200, missingEnv=${(r.missingEnv || []).length})`);
    }
  }
}

const md = lines.join('\n') + '\n';
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
console.log(md);

if (s.publishedCount > 0) {
  postIssueComment(md);
}
