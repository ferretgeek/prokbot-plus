import { readFile } from 'node:fs/promises';
import { boundedBody, isObject, isList } from '../server/media-http.mjs';
import { check, HttpError } from '../server/security.mjs';
import { webTool } from './web-services.mjs';
import { createHostImageService } from './media-services.mjs';
/** Never expand the recovered Host's outbound network capability for provider traffic. */
export async function internalMediaClient() {
    const endpoint = process.env.GROKBOT_MEDIA_URL ?? process.env.GROKBOT_NOTIFICATION_URL;
    const tokenFile = process.env.GROKBOT_INTERNAL_HOST_TOKEN_FILE;
    if (!endpoint)
        return null;
    check(tokenFile, 503, 'Internal media authentication is not configured');
    const base = new URL(endpoint);
    const token = (await readFile(tokenFile, 'utf8')).trim();
    check(/^[A-Za-z0-9_-]{32,256}$/.test(token), 500, 'Invalid internal Host credential');
    return async (path, body, signal) => {
        const response = await fetch(new URL(path, base), { method: 'POST', redirect: 'error',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
            signal: AbortSignal.any([AbortSignal.timeout(21 * 60_000), ...(signal ? [signal] : [])]) });
        let result;
        try {
            result = JSON.parse((await boundedBody(response, 96 * 1024 * 1024)).toString('utf8'));
        }
        catch (error) {
            if (isObject(error) && error.status)
                throw error;
            throw new HttpError(502, 'Invalid internal service response');
        }
        if (!response.ok)
            throw new HttpError(response.status, isObject(result) && typeof result.error === 'string' && result.error || 'Internal service request failed');
        return result;
    };
}
export function remoteMediaServices(call) {
    return {
        async generate(kind, input, { signal, requestId, jobId, onRequestId } = {}) {
            const result = await call('/internal/media/generate', { kind, input, requestId, jobId }, signal);
            check(isObject(result) && typeof result.jobId === 'string' && typeof result.modelId === 'string'
                && isList(result.outputs) && result.outputs.length > 0, 502, 'Invalid internal media result');
            await onRequestId?.(result.jobId);
            return { jobId: result.jobId, modelId: result.modelId, outputs: result.outputs.map(output => {
                    check(isObject(output) && typeof output.base64 === 'string' && typeof output.mimeType === 'string', 502, 'Invalid internal media result');
                    return { bytes: Buffer.from(output.base64, 'base64'), mimeType: output.mimeType };
                }) };
        },
        async analyze(kind, input, { signal } = {}) {
            const result = await call('/internal/media/analyze', { kind, input }, signal);
            check(isObject(result) && typeof result.text === 'string', 502, 'Invalid internal analysis result');
            return { text: result.text };
        },
        createGenerateImageService(options) { return createHostImageService(this.generate.bind(this), options); },
    };
}
export function remoteWebServices(call) {
    const invoke = async (kind, value, { modelId, signal } = {}) => {
        const result = await call('/internal/web-services/invoke', {
            kind, value, modelId: typeof modelId === 'function' ? modelId() : modelId,
        }, signal);
        check(isWebResult(result), 502, 'Invalid internal web result');
        return result;
    };
    return { invoke, createWebSearch: (options) => webTool(invoke, 'search', options),
        createWebFetch: (options) => webTool(invoke, 'fetch', options) };
}
function isWebResult(value) {
    if (!isObject(value))
        return false;
    if (typeof value.content === 'string')
        return value.title === undefined || typeof value.title === 'string';
    return (value.answer === undefined || typeof value.answer === 'string') && isList(value.documents)
        && value.documents.every(item => isObject(item) && typeof item.title === 'string'
            && typeof item.url === 'string' && typeof item.text === 'string');
}
