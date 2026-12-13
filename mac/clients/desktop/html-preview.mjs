export const HTML_PREVIEW_SCHEME = 'sand-html-preview';
export const HTML_PREVIEW_PRIVILEGES = { scheme: HTML_PREVIEW_SCHEME, privileges: { standard: true, secure: true } };
export const HTML_PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; worker-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";
const protocol = `${HTML_PREVIEW_SCHEME}:`;
function parseUrl(value) {
    try {
        return new URL(value);
    }
    catch {
        return null;
    }
}
export function parseHtmlPreviewUrl(requestUrl) {
    const url = parseUrl(requestUrl);
    if (url?.protocol !== protocol)
        return { ok: false, status: 400 };
    if (url.hostname.toLowerCase() !== 'attachment' || url.port || url.username || url.password)
        return { ok: false, status: 404 };
    let path;
    try {
        path = decodeURIComponent(url.pathname.replace(/^\//, ''));
    }
    catch {
        return { ok: false, status: 400 };
    }
    if (!path.trim() || path.includes('\0'))
        return { ok: false, status: 400 };
    if (!/\.(?:html|htm)$/i.test(path))
        return { ok: false, status: 404 };
    return { ok: true, path };
}
function errorResponse(status) {
    return new Response(null, { status, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } });
}
export function createHtmlPreview() {
    let reader;
    return {
        setReader(fn) { reader = fn; },
        clearReader() { reader = undefined; },
        async handleRequest({ url, method }) {
            const input = parseHtmlPreviewUrl(url);
            if (!input.ok)
                return errorResponse(input.status);
            if (method !== 'GET' && method !== 'HEAD')
                return errorResponse(405);
            if (!reader)
                return errorResponse(503);
            let result;
            try {
                result = await reader({ path: input.path });
            }
            catch {
                return errorResponse(503);
            }
            if (result?.kind !== 'bytes' || !(result.bytes instanceof Uint8Array))
                return errorResponse(404);
            return new Response(method === 'HEAD' ? null : result.bytes, { status: 200, headers: {
                    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': HTML_PREVIEW_CSP,
                } });
        },
    };
}
export function shouldCancelDesktopRequest(details, { server, mainWebContentsId }) {
    const url = parseUrl(details.url);
    if (!url)
        return true;
    if (url.protocol === protocol)
        return mainWebContentsId == null || details.webContentsId !== mainWebContentsId;
    if (['file:', 'data:', 'blob:', 'devtools:'].includes(url.protocol))
        return false;
    const hostOrigin = ['ws:', 'wss:'].includes(url.protocol) ? url.origin.replace(/^ws/, 'http') : url.origin;
    return !server || hostOrigin !== server;
}
export function installHtmlPreviewNavigationGuard(win) {
    win.webContents.on('will-frame-navigate', details => {
        if (!details.isMainFrame && parseUrl(details.frame?.url ?? '')?.protocol === protocol && parseUrl(details.url)?.protocol !== protocol) {
            details.preventDefault();
        }
    });
}
