/**
 * KingstonPass Unified Portal & Private GitHub Release Proxy — Cloudflare Worker
 *
 * Hosts EVERYTHING on one subdomain (recommended: https://kingston.zmrt.online):
 *   - GET /                       -> Standalone download website (public/index.html)
 *                                    (or install.sh when requested by curl/wget)
 *   - GET /install.sh             -> Auto-updating Linux AppImage & macOS DMG installer
 *   - GET /api/latest             -> Public JSON latest release metadata (zero secrets)
 *   - GET /api/list               -> Public JSON list of releases & downloadable assets (zero secrets)
 *   - GET /download/android       -> Streams latest .apk from private GitHub release
 *   - GET /download/windows       -> Streams latest .exe (?portable=1 for portable)
 *   - GET /download/linux         -> Streams latest .AppImage (?pkg=deb for .deb)
 *   - GET /download/macos         -> Streams latest .dmg (?arch=arm64|x86_64)
 *   - GET /download/extension     -> Streams latest browser extension .zip
 *
 * Cloudflare Variables & Secrets:
 *   - GITHUB_TOKEN    (Secret: fine-grained PAT with Contents: Read-only on private repo)
 *   - GITHUB_OWNER    (Variable: GitHub username or org)
 *   - GITHUB_REPO     (Variable: private repo name)
 *   - ALLOWED_ORIGIN  (Optional Variable: e.g. "https://kingston.zmrt.online")
 */

const ALLOWED_REDIRECT_HOSTS = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'api.github.com',
];

const SUPPORTED_PLATFORMS = ['android', 'windows', 'linux', 'macos', 'extension'];

function sanitizeFilename(name) {
  return String(name || 'download.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function readGithubConfig(env) {
  const owner = String(env?.GITHUB_OWNER || '').trim();
  const repo = String(env?.GITHUB_REPO || '').trim();
  const token = String(env?.GITHUB_TOKEN || '').trim();
  return { owner, repo, token };
}

function githubApiHeaders(token, accept = 'application/vnd.github+json') {
  return {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'KingstonPass-Release-Proxy/1.1',
  };
}

function buildGithubErrorHint(status) {
  if (status === 401) {
    return 'GITHUB_TOKEN is invalid, expired, or has whitespace. Re-add it as a Secret in Cloudflare Workers Settings.';
  }
  if (status === 403) {
    return 'GITHUB_TOKEN lacks Contents: Read-only access to the repository, or GitHub rate limit was reached.';
  }
  if (status === 404) {
    return 'Repository or published release not found. Verify GITHUB_OWNER, GITHUB_REPO, token repository access, and that a non-draft release exists.';
  }
  return 'Upstream GitHub API request failed.';
}

function isAllowedRedirectHost(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_REDIRECT_HOSTS.some(
      (host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`)
    );
  } catch {
    return false;
  }
}

function corsHeaders(env) {
  const origin = String(env?.ALLOWED_ORIGIN || '*').trim() || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'X-Content-Type-Options': 'nosniff',
  };
}

function jsonResponse(payload, status, env, cacheControl = 'no-store') {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders(env),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
    },
  });
}

function isCliUserAgent(request) {
  const ua = (request.headers.get('user-agent') || '').toLowerCase();
  const accept = (request.headers.get('accept') || '').toLowerCase();
  return ua.includes('curl') || ua.includes('wget') || (!accept.includes('text/html') && ua.length === 0);
}

async function fetchReleasesList(env) {
  const { owner, repo, token } = readGithubConfig(env);
  if (!owner || !repo || !token) {
    const err = new Error('Missing GITHUB_OWNER, GITHUB_REPO, or GITHUB_TOKEN secret');
    err.status = 500;
    err.hint = 'Set GITHUB_OWNER, GITHUB_REPO (Variables) and GITHUB_TOKEN (Secret) in Cloudflare Workers Settings.';
    throw err;
  }

  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=15`;
  const resp = await fetch(url, {
    headers: githubApiHeaders(token),
  });

  if (!resp.ok) {
    const err = new Error(`GitHub API returned ${resp.status}`);
    err.status = resp.status;
    err.hint = buildGithubErrorHint(resp.status);
    throw err;
  }

  const list = await resp.json();
  if (!Array.isArray(list)) {
    return [];
  }
  return list.filter((rel) => rel && !rel.draft);
}

async function fetchLatestRelease(env) {
  const { owner, repo, token } = readGithubConfig(env);
  if (!owner || !repo || !token) {
    const err = new Error('Missing GITHUB_OWNER, GITHUB_REPO, or GITHUB_TOKEN secret');
    err.status = 500;
    err.hint = 'Set GITHUB_OWNER, GITHUB_REPO (Variables) and GITHUB_TOKEN (Secret) in Cloudflare Workers Settings.';
    throw err;
  }

  const latestUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
  const resp = await fetch(latestUrl, {
    headers: githubApiHeaders(token),
  });

  if (resp.ok) {
    return resp.json();
  }

  // Fallback: if /releases/latest returns 404 (e.g. only prereleases or non-latest tag),
  // inspect published releases list directly.
  if (resp.status === 404) {
    const list = await fetchReleasesList(env);
    const withAssets = list.find((r) => Array.isArray(r.assets) && r.assets.length > 0);
    if (withAssets) return withAssets;
    if (list.length > 0) return list[0];
  }

  const err = new Error(`GitHub API returned ${resp.status}`);
  err.status = resp.status;
  err.hint = buildGithubErrorHint(resp.status);
  throw err;
}

function findAsset(assets, matcher) {
  return (assets || []).find((a) => typeof a?.name === 'string' && matcher(a.name.toLowerCase())) || null;
}

function pickPlatformAsset(assets, platform, searchParams) {
  const wantPortable = searchParams.get('portable') === '1';
  const wantPkg = (searchParams.get('pkg') || '').toLowerCase();
  const wantArch = (searchParams.get('arch') || '').toLowerCase();

  switch (platform) {
    case 'android':
      return findAsset(assets, (n) => n.endsWith('.apk'));
    case 'windows':
      if (wantPortable) return findAsset(assets, (n) => n.includes('portable') && n.endsWith('.exe'));
      return (
        findAsset(assets, (n) => n.includes('setup') && n.endsWith('.exe')) ||
        findAsset(assets, (n) => n.endsWith('.exe'))
      );
    case 'linux':
      if (wantPkg === 'deb') return findAsset(assets, (n) => n.endsWith('.deb'));
      return (
        findAsset(assets, (n) => n.endsWith('.appimage')) ||
        findAsset(assets, (n) => n.endsWith('.deb'))
      );
    case 'macos':
      if (wantArch.includes('arm') || wantArch.includes('aarch')) {
        return (
          findAsset(assets, (n) => n.includes('arm64') && n.endsWith('.dmg')) ||
          findAsset(assets, (n) => n.endsWith('.dmg'))
        );
      }
      if (wantArch.includes('x86') || wantArch.includes('x64')) {
        return (
          findAsset(assets, (n) => (n.includes('x86_64') || n.includes('x64')) && n.endsWith('.dmg')) ||
          findAsset(assets, (n) => n.endsWith('.dmg'))
        );
      }
      return findAsset(assets, (n) => n.endsWith('.dmg'));
    case 'extension':
      return findAsset(assets, (n) => n.includes('extension') && n.endsWith('.zip'));
    default:
      return null;
  }
}

function mapPlatformFromFilename(name) {
  const n = String(name || '').toLowerCase();
  if (n.endsWith('.apk')) return 'android';
  if (n.endsWith('.msix')) return 'windows-msix';
  if (n.includes('portable') && n.endsWith('.exe')) return 'windows-portable';
  if (n.endsWith('.exe')) return 'windows';
  if (n.endsWith('.appimage')) return 'linux';
  if (n.endsWith('.deb')) return 'linux-deb';
  if (n.endsWith('.dmg')) return 'macos';
  if (n.includes('extension') && n.endsWith('.zip')) return 'extension';
  return 'other';
}

function downloadPathForAsset(name) {
  const n = String(name || '').toLowerCase();
  if (n.endsWith('.apk')) return '/download/android';
  if (n.includes('portable') && n.endsWith('.exe')) return '/download/windows?portable=1';
  if (n.endsWith('.exe')) return '/download/windows';
  if (n.endsWith('.deb')) return '/download/linux?pkg=deb';
  if (n.endsWith('.appimage')) return '/download/linux';
  if (n.endsWith('.dmg')) return '/download/macos';
  if (n.includes('extension') && n.endsWith('.zip')) return '/download/extension';
  return null;
}

function serializeReleaseSummary(release, origin, searchParams) {
  const tag = release?.tag_name || 'v1.0.0';
  const version = tag.replace(/^v/i, '');
  const assets = Array.isArray(release?.assets) ? release.assets : [];

  const mappedAssets = SUPPORTED_PLATFORMS
    .map((platform) => {
      const found = pickPlatformAsset(assets, platform, searchParams);
      return found
        ? {
            platform,
            name: sanitizeFilename(found.name),
            size: found.size,
            downloadUrl: `${origin}/download/${platform}`,
          }
        : null;
    })
    .filter(Boolean);

  const allFiles = assets.map((asset) => {
    const safeName = sanitizeFilename(asset.name);
    const dlPath = downloadPathForAsset(safeName);
    return {
      name: safeName,
      platform: mapPlatformFromFilename(safeName),
      size: asset.size || 0,
      downloadUrl: dlPath ? `${origin}${dlPath}` : null,
    };
  });

  return {
    tag,
    version,
    prerelease: Boolean(release?.prerelease),
    publishedAt: release?.published_at || null,
    installCommand: `curl -fsSL ${origin}/install.sh | sh`,
    assets: mappedAssets,
    files: allFiles,
  };
}

async function streamPrivateAsset(asset, env, isHead = false) {
  const { token } = readGithubConfig(env);
  if (!token) {
    return jsonResponse(
      { error: 'Missing GITHUB_TOKEN secret', hint: buildGithubErrorHint(401) },
      500,
      env
    );
  }

  // Fetch asset download URL with redirect: 'manual' so Authorization is NEVER
  // forwarded to signed CDN storage hosts.
  const apiRes = await fetch(asset.url, {
    headers: githubApiHeaders(token, 'application/octet-stream'),
    redirect: 'manual',
  });

  const safeName = sanitizeFilename(asset.name);
  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Disposition', `attachment; filename="${safeName}"`);
  headers.set('Cache-Control', 'public, max-age=180');

  if (apiRes.status >= 300 && apiRes.status < 400) {
    const loc = apiRes.headers.get('location');
    if (!loc || !isAllowedRedirectHost(loc)) {
      return jsonResponse({ error: 'Disallowed upstream redirect host' }, 502, env);
    }

    if (isHead) {
      headers.set('Content-Type', asset.content_type || 'application/octet-stream');
      if (asset.size) headers.set('Content-Length', String(asset.size));
      return new Response(null, { status: 200, headers });
    }

    const cdnRes = await fetch(loc, {
      redirect: 'follow',
      headers: { 'User-Agent': 'KingstonPass-Release-Proxy/1.1' },
    });
    if (!cdnRes.ok) {
      return jsonResponse(
        { error: `Failed to stream release asset (${cdnRes.status})` },
        cdnRes.status,
        env
      );
    }
    headers.set('Content-Type', cdnRes.headers.get('content-type') || asset.content_type || 'application/octet-stream');
    const len = cdnRes.headers.get('content-length') || (asset.size ? String(asset.size) : '');
    if (len) headers.set('Content-Length', len);
    return new Response(cdnRes.body, { status: 200, headers });
  }

  if (!apiRes.ok) {
    return jsonResponse(
      {
        error: `GitHub asset fetch failed (${apiRes.status})`,
        hint: buildGithubErrorHint(apiRes.status),
      },
      apiRes.status,
      env
    );
  }

  headers.set('Content-Type', apiRes.headers.get('content-type') || asset.content_type || 'application/octet-stream');
  if (isHead) {
    const len = apiRes.headers.get('content-length') || (asset.size ? String(asset.size) : '');
    if (len) headers.set('Content-Length', len);
    return new Response(null, { status: 200, headers });
  }
  return new Response(apiRes.body, { status: 200, headers });
}

function buildInstallScript(origin) {
  return `#!/usr/bin/env sh
set -eu

BASE_URL="${origin}"
OS="$(uname -s)"
ARCH="$(uname -m)"

echo "KingstonPass installer — detecting platform (\$OS / \$ARCH)..."

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "\$TMP_DIR"; }
trap cleanup EXIT

case "\$OS" in
  Linux)
    DEST_DIR="\$HOME/.local/bin"
    mkdir -p "\$DEST_DIR"
    APP_PATH="\$DEST_DIR/kingstonpass"
    echo "Downloading latest KingstonPass Linux AppImage..."
    curl -fL --progress-bar "\$BASE_URL/download/linux" -o "\$TMP_DIR/KingstonPass.AppImage"
    chmod +x "\$TMP_DIR/KingstonPass.AppImage"
    mv "\$TMP_DIR/KingstonPass.AppImage" "\$APP_PATH"
    echo "Installed to \$APP_PATH"
    case ":\$PATH:" in
      *":\$DEST_DIR:"*) echo "Run 'kingstonpass' to start." ;;
      *) echo "Add \$DEST_DIR to your PATH, then run 'kingstonpass'." ;;
    esac
    ;;
  Darwin)
    DMG_PATH="\$TMP_DIR/KingstonPass.dmg"
    MOUNT_DIR="\$TMP_DIR/mnt"
    mkdir -p "\$MOUNT_DIR"
    echo "Downloading latest KingstonPass macOS DMG (\$ARCH)..."
    curl -fL --progress-bar "\$BASE_URL/download/macos?arch=\$ARCH" -o "\$DMG_PATH"
    hdiutil attach "\$DMG_PATH" -mountpoint "\$MOUNT_DIR" -nobrowse -quiet
    APP_BUNDLE="\$(find "\$MOUNT_DIR" -maxdepth 2 -name '*.app' | head -n 1 || true)"
    if [ -z "\$APP_BUNDLE" ]; then
      hdiutil detach "\$MOUNT_DIR" -quiet || true
      echo "Error: KingstonPass .app bundle not found in DMG." >&2
      exit 1
    fi
    TARGET_APPS="/Applications"
    if [ ! -w "\$TARGET_APPS" ]; then
      TARGET_APPS="\$HOME/Applications"
      mkdir -p "\$TARGET_APPS"
    fi
    APP_NAME="\$(basename "\$APP_BUNDLE")"
    rm -rf "\$TARGET_APPS/\$APP_NAME"
    cp -R "\$APP_BUNDLE" "\$TARGET_APPS/\$APP_NAME"
    hdiutil detach "\$MOUNT_DIR" -quiet || true
    echo "Installed \$TARGET_APPS/\$APP_NAME"
    echo "Tip: re-run this exact same command anytime to update to the latest release."
    ;;
  *)
    echo "Unsupported OS: \$OS. Use the Windows installer at \$BASE_URL/download/windows" >&2
    exit 1
    ;;
esac
`;
}

function buildFallbackHtml(origin) {
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>KingstonPass Downloads</title>
<style>body{font-family:system-ui,sans-serif;background:#07080b;color:#f3f6fb;margin:0;padding:48px 20px}
.box{max-width:600px;margin:0 auto;background:#0e1117;border:1px solid #1d2330;border-radius:18px;padding:28px}
a.dl{display:block;margin:10px 0;padding:12px 16px;border-radius:10px;background:#175ddc;color:#fff;text-decoration:none;text-align:center;font-weight:600}
pre{background:#050609;color:#e6edf9;border:1px solid #1d2330;padding:12px;border-radius:10px;direction:ltr;overflow:auto}
.legal{margin-top:20px;display:flex;gap:16px;font-size:13px;color:#98a3b6}.legal a{color:#5adbc6}</style></head>
<body><div class="box"><h1>KingstonPass Downloads</h1>
<a class="dl" href="${origin}/download/android">Android (.apk)</a>
<a class="dl" href="${origin}/download/windows">Windows (.exe)</a>
<a class="dl" href="${origin}/download/extension">Browser Extension (.zip)</a>
<a class="dl" href="${origin}/download/linux">Linux (.AppImage)</a>
<a class="dl" href="${origin}/download/macos">macOS (.dmg)</a>
<pre>curl -fsSL ${origin}/install.sh | sh</pre>
<div class="legal"><a href="${origin}/privacy.html">Privacy Policy</a><a href="${origin}/terms.html">Terms of Use</a></div></div></body></html>`;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: corsHeaders(env) });
    }

    const isHead = request.method === 'HEAD';
    const reqUrl = new URL(request.url);
    const path = reqUrl.pathname.replace(/\/+$/, '') || '/';

    if (path === '/install.sh' || (path === '/' && isCliUserAgent(request))) {
      return new Response(isHead ? null : buildInstallScript(reqUrl.origin), {
        status: 200,
        headers: {
          ...corsHeaders(env),
          'Content-Type': 'text/x-shellscript; charset=utf-8',
          'Cache-Control': 'public, max-age=180',
        },
      });
    }

    if (path === '/api/list') {
      try {
        const releases = await fetchReleasesList(env);
        const serialized = releases.map((rel) =>
          serializeReleaseSummary(rel, reqUrl.origin, reqUrl.searchParams)
        );
        const latest =
          serialized.find((r) => r.files.length > 0) || serialized[0] || null;

        return jsonResponse(
          {
            ok: true,
            latest,
            count: serialized.length,
            releases: serialized,
          },
          200,
          env,
          'public, max-age=60'
        );
      } catch (err) {
        return jsonResponse(
          {
            ok: false,
            error: err instanceof Error ? err.message : 'Release proxy error',
            hint: err?.hint || buildGithubErrorHint(err?.status),
            upstreamStatus: err?.status || null,
          },
          err?.status === 401 || err?.status === 403 ? err.status : 502,
          env,
          'no-store'
        );
      }
    }

    if (path === '/api/latest' || /^\/download\/(android|windows|linux|macos|extension)$/.test(path)) {
      try {
        const release = await fetchLatestRelease(env);
        const assets = Array.isArray(release.assets) ? release.assets : [];

        if (path === '/api/latest') {
          const summary = serializeReleaseSummary(release, reqUrl.origin, reqUrl.searchParams);
          return jsonResponse(summary, 200, env, 'public, max-age=60');
        }

        const match = path.match(/^\/download\/(android|windows|linux|macos|extension)$/);
        if (match) {
          const asset = pickPlatformAsset(assets, match[1], reqUrl.searchParams);
          if (!asset) {
            return jsonResponse(
              {
                error: `No release asset found for platform: ${match[1]}`,
                availableFiles: assets.map((a) => sanitizeFilename(a.name)),
              },
              404,
              env,
              'no-store'
            );
          }
          return streamPrivateAsset(asset, env, isHead);
        }
      } catch (err) {
        return jsonResponse(
          {
            ok: false,
            error: err instanceof Error ? err.message : 'Release proxy error',
            hint: err?.hint || buildGithubErrorHint(err?.status),
            upstreamStatus: err?.status || null,
          },
          err?.status === 401 || err?.status === 403 ? err.status : 502,
          env,
          'no-store'
        );
      }
    }

    // Serve standalone KingstonPass download site assets from Cloudflare Static Assets
    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      let decodedPath = path;
      try {
        decodedPath = decodeURIComponent(path);
      } catch {
        decodedPath = path;
      }
      if (decodedPath === '/robots.txt') {
        const mappedUrl = new URL('/robots.txt', reqUrl.origin);
        const res = await env.ASSETS.fetch(new Request(mappedUrl.toString(), request));
        const headers = new Headers(res.headers);
        headers.set('Content-Type', 'text/plain; charset=utf-8');
        headers.set('Cache-Control', 'public, max-age=3600');
        return new Response(res.body, { status: res.status, headers });
      }
      if (decodedPath === '/sitemap.xml') {
        const mappedUrl = new URL('/sitemap.xml', reqUrl.origin);
        const res = await env.ASSETS.fetch(new Request(mappedUrl.toString(), request));
        const headers = new Headers(res.headers);
        headers.set('Content-Type', 'application/xml; charset=utf-8');
        headers.set('Cache-Control', 'public, max-age=3600');
        return new Response(res.body, { status: res.status, headers });
      }
      if (decodedPath === '/llms.txt' || decodedPath === '/llms-full.txt') {
        const mappedUrl = new URL('/llms.txt', reqUrl.origin);
        const res = await env.ASSETS.fetch(new Request(mappedUrl.toString(), request));
        const headers = new Headers(res.headers);
        headers.set('Content-Type', 'text/markdown; charset=utf-8');
        headers.set('Cache-Control', 'public, max-age=3600');
        return new Response(res.body, { status: res.status, headers });
      }
      if (
        decodedPath === '/privacy' ||
        decodedPath === '/privacy.html' ||
        decodedPath === '/سياسة-الخصوصية' ||
        decodedPath === '/سياسات-الخصوصية'
      ) {
        const mappedUrl = new URL('/privacy.html', reqUrl.origin);
        return env.ASSETS.fetch(new Request(mappedUrl.toString(), request));
      }
      if (
        decodedPath === '/terms' ||
        decodedPath === '/terms.html' ||
        decodedPath === '/شروط-الاستخدام'
      ) {
        const mappedUrl = new URL('/terms.html', reqUrl.origin);
        return env.ASSETS.fetch(new Request(mappedUrl.toString(), request));
      }
      return env.ASSETS.fetch(request);
    }

    if (path === '/') {
      return new Response(isHead ? null : buildFallbackHtml(reqUrl.origin), {
        status: 200,
        headers: {
          ...corsHeaders(env),
          'Content-Type': 'text/html; charset=utf-8',
        },
      });
    }

    return new Response('Not found', { status: 404, headers: corsHeaders(env) });
  },
};
