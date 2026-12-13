import { grokText } from './desktop/i18n.mjs';
export const HTML_PREVIEW_SCHEME = 'sand-html-preview';
export const STATIC_PREVIEW_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; connect-src 'none'; worker-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
const protocol = `${HTML_PREVIEW_SCHEME}:`;
const svg = 'http://www.w3.org/2000/svg';
const blockedTags = new Set([
    'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base', 'portal', 'link',
    'template', 'animate', 'animatemotion', 'animatetransform', 'set',
]);
const blockedMeta = new Set(['refresh', 'content-security-policy', 'content-security-policy-report-only', 'set-cookie', 'location']);
const blockedAttributes = new Set(['srcdoc', 'ping', 'formaction', 'action', 'background', 'cite', 'data', 'srcset', 'xml:base']);
const previewMeta = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${STATIC_PREVIEW_CSP}"><meta name="referrer" content="no-referrer">`;
const loadFailed = () => grokText('无法加载 HTML 预览。请查看「来源」或下载文件。', 'Could not load the HTML preview. Use Source or Download.');
export function parseHtmlPreviewUrl(src) {
    if (typeof src !== 'string')
        return { ok: false };
    // Non-special schemes (like sand-html-preview:) parse differently across older WebView, Firefox
    // and newer Chromium URL implementations, so match the fixed authority and path directly.
    const match = /^sand-html-preview:\/\/([^/?#\\]+)(\/[^?#]*)(?:[?#][\s\S]*)?$/i.exec(src);
    if (!match || match[1].toLowerCase() !== 'attachment')
        return { ok: false };
    try {
        const path = decodeURIComponent(match[2].slice(1));
        if (path.trim() && !path.includes('\0') && /\.(?:html|htm)$/i.test(path))
            return { ok: true, path };
    }
    catch { }
    return { ok: false };
}
export function decodeHtmlBytes(bytes) {
    const [a, b] = bytes.subarray(0, 2);
    return new TextDecoder(a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8').decode(bytes);
}
export function buildNoticeHtml(message) {
    const escaped = message.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
    return `<!doctype html>\n<html><head>${previewMeta}<style>:root{color-scheme:light dark}body{font:1rem system-ui;margin:1.25rem}</style></head><body><p>${escaped}</p></body></html>`;
}
function sanitizeAttribute(tag, isSvg, name, value) {
    if (name.startsWith('on') || blockedAttributes.has(name))
        return null;
    const href = name === 'href' || name === 'xlink:href';
    if (tag === 'a' || tag === 'area') {
        if (href) {
            const trimmed = value.trim();
            return trimmed.startsWith('#') ? `about:srcdoc${trimmed}` : null;
        }
        if (name === 'target' || name === 'download' || name === 'rel')
            return null;
    }
    if (!href && name !== 'src' && name !== 'poster')
        return value;
    if (isSvg && href && value.trim().startsWith('#'))
        return value.trim();
    const media = (name === 'src' && ['img', 'source', 'audio', 'video'].includes(tag))
        || (name === 'poster' && tag === 'video') || (isSvg && href && tag === 'image');
    return media && /^[\t\n\f\r ]*data:(?:image|audio|video)\//i.test(value) ? value : null;
}
export function sanitizeStaticPreviewHtml(html, { parseHtml } = {}) {
    if (!parseHtml && typeof DOMParser === 'undefined')
        return buildNoticeHtml(loadFailed());
    const doc = (parseHtml ?? (text => new DOMParser().parseFromString(text, 'text/html')))(html);
    for (const element of doc.querySelectorAll('*')) {
        const tag = element.localName.toLowerCase();
        if (blockedTags.has(tag) || (tag === 'meta' && blockedMeta.has(element.getAttribute('http-equiv')?.trim().toLowerCase() ?? ''))) {
            element.remove();
            continue;
        }
        for (const { name, value } of [...element.attributes]) {
            const next = sanitizeAttribute(tag, element.namespaceURI === svg, name.toLowerCase(), value);
            if (next === null)
                element.removeAttribute(name);
            else if (next !== value)
                element.setAttribute(name, next);
        }
    }
    const head = doc.head ?? doc.documentElement.insertBefore(doc.createElement('head'), doc.documentElement.firstChild);
    head.insertAdjacentHTML('afterbegin', previewMeta);
    return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}
export function installHtmlPreviewFrames({ readAttachmentBytes, parseHtml }) {
    const states = new WeakMap();
    let active = true;
    const isPreview = (src) => src?.toLowerCase().startsWith(protocol);
    const isFrame = (node) => 'localName' in node && node.localName === 'iframe';
    const forFrames = (node, visit) => {
        if (isFrame(node))
            visit(node);
        if ('querySelectorAll' in node) {
            for (const frame of node.querySelectorAll('iframe'))
                visit(frame);
        }
    };
    async function load(iframe, state, generation) {
        const input = parseHtmlPreviewUrl(state.source);
        if (!input.ok) {
            iframe.srcdoc = buildNoticeHtml(grokText('无效的 HTML 附件。', 'Invalid HTML attachment.'));
            return;
        }
        let html;
        try {
            const result = await readAttachmentBytes({ path: input.path });
            if (!active || generation !== state.generation || !iframe.isConnected)
                return;
            if (result?.kind === 'bytes' && result.bytes instanceof Uint8Array) {
                const text = decodeHtmlBytes(result.bytes);
                html = text.trim() ? sanitizeStaticPreviewHtml(text, { parseHtml })
                    : buildNoticeHtml(grokText('HTML 附件为空。', 'The HTML attachment is empty.'));
            }
            else if (result?.kind === 'too-large') {
                html = buildNoticeHtml(grokText('HTML 附件太大，无法预览。请下载文件。', 'The HTML attachment is too large to preview. Use Download.'));
            }
        }
        catch { }
        if (active && generation === state.generation && iframe.isConnected)
            iframe.srcdoc = html ?? buildNoticeHtml(loadFailed());
    }
    function sync(iframe, added = false) {
        if (!iframe.isConnected)
            return;
        let state = states.get(iframe);
        if (state?.mutating)
            return;
        const src = iframe.getAttribute('src');
        if (!isPreview(src)) {
            if (!state)
                return;
            if (src !== null) {
                state.generation++;
                states.delete(iframe);
                iframe.removeAttribute('srcdoc');
                return;
            }
            if (iframe.getAttribute('sandbox') !== '')
                iframe.setAttribute('sandbox', '');
            // A pending load was invalidated on removal. Resume if this DOM node was reinserted.
            if (added && !iframe.srcdoc)
                void load(iframe, state, ++state.generation);
            return;
        }
        if (!state) {
            state = { source: null, generation: 0, mutating: false };
            states.set(iframe, state);
        }
        const changed = state.source !== src;
        state.source = src;
        state.mutating = true;
        if (iframe.getAttribute('sandbox') !== '')
            iframe.setAttribute('sandbox', '');
        iframe.setAttribute('referrerpolicy', 'no-referrer');
        iframe.removeAttribute('src');
        if (changed)
            iframe.srcdoc = '';
        state.mutating = false;
        if (changed)
            void load(iframe, state, ++state.generation);
    }
    const observer = new MutationObserver(records => {
        for (const record of records)
            for (const node of record.removedNodes ?? [])
                forFrames(node, frame => {
                    const state = states.get(frame);
                    if (state)
                        state.generation++;
                });
        for (const record of records) {
            if (record.type === 'attributes' && isFrame(record.target))
                sync(record.target);
            if (record.type === 'childList')
                for (const node of record.addedNodes)
                    forFrames(node, iframe => sync(iframe, true));
        }
    });
    const root = document.documentElement;
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'sandbox'] });
    forFrames(root, sync);
    return () => { active = false; observer.disconnect(); };
}
