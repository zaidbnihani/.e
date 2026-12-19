/**
 * KingstonPass Unified Portal & Private GitHub Release Proxy — Cloudflare Worker
 *
 * Hosts EVERYTHING on one subdomain (recommended: https://kingston.zmrt.online):
 *   - GET /                       -> Standalone download website (public/index.html)
 *                                    (or install.sh when requested by curl/wget)
 *   - GET /install.sh             -> Auto-updating Linux AppImage & macOS DMG installer
 *   - GET /api/latest             -> Public JSON release metadata (cached 180s, zero secrets)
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

function sanitizeFilename(name) {
  return String(name || 'download.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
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
  const origin = env.ALLOWED_ORIGIN || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'X-Content-Type-Options': 'nosniff',
  };
}

function isCliUserAgent(request) {
  const ua = (request.headers.get('user-agent') || '').toLowerCase();
  const accept = (request.headers.get('accept') || '').toLowerCase();
  return ua.includes('curl') || ua.includes('wget') || (!accept.includes('text/html') && ua.length === 0);
}

async function fetchLatestRelease(env) {
  const owner = (env.GITHUB_OWNER || '').trim();
  const repo = (env.GITHUB_REPO || '').trim();
  const token = (env.GITHUB_TOKEN || '').trim();
  if (!owner || !repo || !token) {
    throw new Error('Missing GITHUB_OWNER, GITHUB_REPO, or GITHUB_TOKEN secret');
  }
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'KingstonPass-Release-Proxy/1.0',
    },
    cf: { cacheTtl: 180, cacheEverything: true },
  });
  if (!resp.ok) {
    throw new Error(`GitHub API returned ${resp.status}`);
  }
  return resp.json();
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

async function streamPrivateAsset(asset, env) {
  // Fetch asset download URL with redirect: 'manual' so Authorization is NEVER
  // forwarded to signed CDN storage hosts.
  const apiRes = await fetch(asset.url, {
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/octet-stream',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'KingstonPass-Release-Proxy/1.0',
    },
    redirect: 'manual',
  });

  const safeName = sanitizeFilename(asset.name);
  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Disposition', `attachment; filename="${safeName}"`);
  headers.set('Cache-Control', 'public, max-age=180');

  if (apiRes.status >= 300 && apiRes.status < 400) {
    const loc = apiRes.headers.get('location');
    if (!loc || !isAllowedRedirectHost(loc)) {
      return new Response('Disallowed upstream redirect host', { status: 502, headers: corsHeaders(env) });
    }
    const cdnRes = await fetch(loc, { redirect: 'follow' });
    if (!cdnRes.ok) {
      return new Response('Failed to stream release asset', { status: cdnRes.status, headers: corsHeaders(env) });
    }
    headers.set('Content-Type', cdnRes.headers.get('content-type') || 'application/octet-stream');
    const len = cdnRes.headers.get('content-length');
    if (len) headers.set('Content-Length', len);
    return new Response(cdnRes.body, { status: 200, headers });
  }

  if (!apiRes.ok) {
    return new Response(`GitHub asset fetch failed (${apiRes.status})`, { status: apiRes.status, headers: corsHeaders(env) });
  }

  headers.set('Content-Type', apiRes.headers.get('content-type') || 'application/octet-stream');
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

    const reqUrl = new URL(request.url);
    const path = reqUrl.pathname.replace(/\/+$/, '') || '/';

    if (path === '/install.sh' || (path === '/' && isCliUserAgent(request))) {
      return new Response(buildInstallScript(reqUrl.origin), {
        status: 200,
        headers: {
          ...corsHeaders(env),
          'Content-Type': 'text/x-shellscript; charset=utf-8',
          'Cache-Control': 'public, max-age=180',
        },
      });
    }

    if (path === '/api/latest' || /^\/download\/(android|windows|linux|macos|extension)$/.test(path)) {
      try {
        const release = await fetchLatestRelease(env);
        const tag = release.tag_name || 'v1.0.0';
        const version = tag.replace(/^v/i, '');
        const assets = Array.isArray(release.assets) ? release.assets : [];

        if (path === '/api/latest') {
          const mapped = ['android', 'windows', 'linux', 'macos', 'extension']
            .map((platform) => {
              const found = pickPlatformAsset(assets, platform, reqUrl.searchParams);
              return found
                ? {
                    platform,
                    name: sanitizeFilename(found.name),
                    size: found.size,
                    downloadUrl: `${reqUrl.origin}/download/${platform}`,
                  }
                : null;
            })
            .filter(Boolean);

          return new Response(
            JSON.stringify({
              tag,
              version,
              publishedAt: release.published_at || null,
              installCommand: `curl -fsSL ${reqUrl.origin}/install.sh | sh`,
              assets: mapped,
            }),
            {
              status: 200,
              headers: {
                ...corsHeaders(env),
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=180',
              },
            }
          );
        }

        const match = path.match(/^\/download\/(android|windows|linux|macos|extension)$/);
        if (match) {
          const asset = pickPlatformAsset(assets, match[1], reqUrl.searchParams);
          if (!asset) {
            return new Response(
              JSON.stringify({ error: `No release asset found for platform: ${match[1]}` }),
              {
                status: 404,
                headers: { ...corsHeaders(env), 'Content-Type': 'application/json; charset=utf-8' },
              }
            );
          }
          return streamPrivateAsset(asset, env);
        }
      } catch (err) {
        return new Response(
          JSON.stringify({ error: err instanceof Error ? err.message : 'Release proxy error' }),
          {
            status: 502,
            headers: { ...corsHeaders(env), 'Content-Type': 'application/json; charset=utf-8' },
          }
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
      return new Response(buildFallbackHtml(reqUrl.origin), {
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
