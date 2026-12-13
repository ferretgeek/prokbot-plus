import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { JsonStore } from '../server/storage.mjs';
import { type Fields, isObject, type downloadMedia } from '../server/media-http.mjs';
import { check, HttpError, hash as digest } from '../server/security.mjs';
import { type MediaKind, type MediaModel, type MediaProvider, mediaModels, readMediaSettings, describeMediaModels } from '../server/media-settings.mjs';
import { analyzeVideo, collectMedia, mediaInput, pollMedia, submitMedia } from '../server/media-providers.mjs';

type Job = {
  id: string; requestKey: string; inputHash: string; kind: 'image' | 'video'; modelId: string; providerId: string;
  providerUrl: string; status: string; createdAt: string; providerJobId?: string; error?: string;
  outputs?: { filename: string; mimeType: string; bytes: number }[];
};
export type GenerationOptions = {
  signal?: AbortSignal; requestId?: string; jobId?: unknown; onRequestId?: (id: string) => void;
};
export type Generation = { jobId: string; modelId: string; outputs: { bytes: Buffer; mimeType: string; filePath?: string }[] };
export type ImageOptions = Pick<GenerationOptions, 'onRequestId'> & {
  persistImage(bytes: Buffer, mimeType: string): Promise<{ absolutePath: string }>;
};
type Generate = (kind: unknown, input: Fields, options?: GenerationOptions) => Promise<Generation>;
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm' };

/** Paid submissions are recorded before sending; uncertain submissions are never automatically repeated. */
export class MediaServices {
  readonly active = new Map<string, Promise<Generation>>();
  readonly requests = new Map<unknown, { operation: Promise<Generation>; fingerprint: string }>();
  readonly store;
  readonly download?: typeof downloadMedia;
  constructor(readonly directory: string, { download }: { download?: typeof downloadMedia } = {}) {
    this.download = download;
    this.store = new JsonStore<{ version: number; jobs: Job[] }>(join(directory, 'media-jobs.json'), { version: 1, jobs: [] });
  }
  async load() { await this.store.load(); return this; }
  async configuration() { return readMediaSettings(this.directory); }
  async models(kind?: MediaKind) { return mediaModels(await this.configuration(), kind); }
  async resolve(kind: MediaKind, modelId: unknown) {
    const config = await this.configuration();
    const selected = modelId || config.defaults[kind];
    const model = mediaModels(config, kind).find(item => item.id === selected);
    check(model, 503, `No enabled ${kind} model is selected`);
    const provider = config.providers.find(item => item.id === model.providerId);
    check(provider, 503, 'Media provider not found');
    return { model, provider };
  }
  async available(kind: MediaKind) {
    const config = await this.configuration();
    return Boolean(config.defaults[kind] && mediaModels(config, kind).some(item => item.id === config.defaults[kind]));
  }
  async describe(kind: MediaKind) {
    return describeMediaModels(await this.models(kind));
  }
  jobs() { return this.store.value.jobs.map(({ inputHash, requestKey, ...item }) => item); }
  async update(id: string, changes: Partial<Job>) {
    await this.store.mutate(state => {
      const job = state.jobs.find(item => item.id === id);
      check(job, 404, 'Media job not found');
      Object.assign(job, changes, { updatedAt: new Date().toISOString() });
    });
  }
  async generate(kind: unknown, input: Fields, options: GenerationOptions = {}) {
    const key = options.requestId || options.jobId || randomUUID();
    const fingerprint = digest(JSON.stringify({ kind, input }));
    const saved = this.requests.get(key);
    if (saved) {
      check(saved.fingerprint === fingerprint, 409, 'Media job input changed');
      return saved.operation;
    }
    check(this.requests.size < 4, 429, 'Media generation is busy');
    const operation = this.generateOnce(kind, input, options); this.requests.set(key, { operation, fingerprint });
    try { return await operation; } finally { this.requests.delete(key); }
  }
  async generateOnce(kind: unknown, input: Fields, { requestId, jobId, signal, onRequestId }: GenerationOptions = {}): Promise<Generation> {
    check(kind === 'image' || kind === 'video', 400, 'Invalid media generation kind');
    if (jobId) check(typeof jobId === 'string' && /^[0-9a-f-]{36}$/.test(jobId), 400, 'Invalid media job');
    const { model, provider } = await this.resolve(kind, input.model);
    const body = mediaInput(model, input, provider.adapter);
    const inputHash = digest(JSON.stringify({ kind, model: model.id, body }));
    if (kind === 'image') check((body.n ?? 1) === 1 && (body.max_images ?? 1) === 1 && (body.num_images ?? 1) === 1,
      400, 'Configure one image per GenerateImage request');
    const requestKey = requestId ? digest(String(requestId)) : randomUUID();
    const job = this.store.value.jobs.find(item => jobId ? item.id === jobId : item.requestKey === requestKey);
    if (job) check(job.inputHash === inputHash, 409, 'Media job input changed');
    else {
      check(!jobId, 404, 'Media job not found');
      check(this.active.size < 4, 429, 'Media generation is busy');
      const created: Job = { id: randomUUID(), requestKey, inputHash, kind, modelId: model.id, providerId: provider.id,
        providerUrl: provider.baseUrl, status: 'submitting', createdAt: new Date().toISOString() };
      await this.store.mutate(state => {
        check(state.jobs.length < 2000, 507, 'Media job history is full');
        state.jobs.push(created);
      });
      return this.run(created, model, provider, body, { signal, onRequestId, submit: true });
    }
    const running = this.active.get(job.id);
    if (running) return running;
    if (job.status === 'completed') return this.cached(job);
    check(!['failed', 'cancelled', 'timeout'].includes(job.status), 409, `Media job ${job.status}`);
    check(job.providerJobId, 409, `Submission status is unknown; inspect media job ${job.id} before submitting again`);
    check(provider.baseUrl === job.providerUrl, 409, 'Media provider address changed');
    return this.run(job, model, provider, body, { signal, onRequestId, submit: false });
  }
  private async run(...args: Parameters<MediaServices['execute']>) {
    const [job] = args;
    const task = this.execute(...args);
    this.active.set(job.id, task);
    try { return await task; } finally { this.active.delete(job.id); }
  }
  async execute(job: Job, model: MediaModel, provider: MediaProvider, body: Fields, { signal, onRequestId, submit }: GenerationOptions & { submit: boolean }) {
    const combined = AbortSignal.any([AbortSignal.timeout(20 * 60_000), ...(signal ? [signal] : [])]);
    try {
      let result: Fields | undefined;
      if (submit) {
        result = await submitMedia(provider, model, body, combined);
        if (result.id) {
          check(typeof result.id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(result.id), 502, 'Invalid provider job ID');
          await this.update(job.id, { providerJobId: result.id, status: 'processing' });
          await onRequestId?.(result.id);
        }
      }
      if (result?.status !== 'completed') {
        const providerJobId = result?.id ?? job.providerJobId;
        check(providerJobId, 502, 'Media service returned no job ID');
        result = await pollMedia(provider, providerJobId, combined);
      }
      const outputs = await collectMedia(result, job.kind, combined, this.download);
      const directory = join(this.directory, 'media-results'); await mkdir(directory, { recursive: true, mode: 0o700 });
      const saved: NonNullable<Job['outputs']> = [];
      for (const output of outputs) {
        const filename = `${digest(output.bytes)}.${extensions[output.mimeType]}`;
        const filePath = join(directory, filename);
        const temporary = `${filePath}.${randomUUID()}.tmp`;
        await writeFile(temporary, output.bytes, { mode: 0o600 }); await rename(temporary, filePath);
        saved.push({ filename, mimeType: output.mimeType, bytes: output.bytes.length });
      }
      await this.update(job.id, { status: 'completed', outputs: saved });
      return { jobId: job.id, modelId: model.id, outputs: outputs.map((item, index) => ({ ...item, filePath: join(directory, saved[index].filename) })) };
    } catch (cause) {
      const error = isObject(cause) ? cause : {};
      const current = this.store.value.jobs.find(item => item.id === job.id);
      const rejected = typeof error.upstreamStatus === 'number' && error.upstreamStatus >= 400 && error.upstreamStatus < 500;
      const status = typeof error.mediaStatus === 'string' && error.mediaStatus
        ? error.mediaStatus : rejected ? 'failed' : current?.providerJobId ? 'pending' : 'uncertain';
      const httpStatus = typeof error.status === 'number' ? error.status : undefined;
      const message = httpStatus ? String(error.message) : 'Media request interrupted';
      await this.update(job.id, { status, error: httpStatus || combined.aborted ? message : 'Media request failed' });
      throw new HttpError(httpStatus || 502, `${message} (job ${job.id})`);
    }
  }
  async cached(job: Job) {
    check(job.outputs, 500, 'Missing cached media outputs');
    const outputs = await Promise.all(job.outputs.map(async item => {
      const filePath = join(this.directory, 'media-results', item.filename);
      return { filePath, mimeType: item.mimeType, bytes: await readFile(filePath) };
    }));
    return { jobId: job.id, modelId: job.modelId, outputs };
  }
  createGenerateImageService(options: ImageOptions) {
    return Object.assign(createHostImageService(this.generate.bind(this), options), {
      available: () => this.available('image'), describeModels: () => this.describe('image'),
    });
  }
  async analyze(kind: unknown, input: Fields, { signal }: { signal?: AbortSignal } = {}) {
    check(kind === 'watchVideo' || kind === 'videoReview', 400, 'Invalid video analysis kind');
    const { model, provider } = await this.resolve(kind, input.model);
    return analyzeVideo(provider, model, input, AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]));
  }
}

export function createHostImageService(generate: Generate, { persistImage, onRequestId }: ImageOptions) {
  return async (ctx: { signal?: AbortSignal }, description: string, _filename?: string, references?: { mimeType: string; data: string }[],
    aspectRatio?: string, options: { model?: string; parameters?: Fields; toolCallId?: string; jobId?: string; signal?: AbortSignal } = {}) => {
    const result = await generate('image', { prompt: description, references, aspectRatio, model: options.model,
      parameters: options.parameters }, { requestId: options.toolCallId, jobId: options.jobId,
      signal: options.signal ?? ctx?.signal, onRequestId });
    check(result.outputs.length === 1, 502, 'GenerateImage requires one output; configure one image per request');
    const image = result.outputs[0];
    const persisted = await persistImage(image.bytes, image.mimeType);
    check(persisted?.absolutePath, 500, 'Could not save generated image');
    return { filePath: persisted.absolutePath, imageData: image.bytes.toString('base64') };
  };
}
