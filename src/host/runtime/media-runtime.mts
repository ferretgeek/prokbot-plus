import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../server/security.mjs';
import { isObject, type Fields } from '../server/media-http.mjs';
import { MediaServices, type ImageOptions } from './media-services.mjs';
import { WebServices, webTool, type ModelId, type WebOptions } from './web-services.mjs';
import { createVideoAnalysisSession } from './media-video-session.mjs';
import { type MediaKind, mediaDefaults, mediaModels, describeMediaModels } from '../server/media-settings.mjs';
import { type WebKind, webDefaults, webRoute } from '../server/web-settings.mjs';
import { type MediaCall, internalMediaClient, remoteMediaServices, remoteWebServices } from './media-client.mjs';

type Attachments = {
  readImage(input: { path: string }): Promise<{ dataUrl?: string } | null>;
  ingestBytes(directory: string, name: string, bytes: Uint8Array): Promise<{ absolutePath: string }>;
};
type VideoArgs = {
  description: string; model?: string; aspect_ratio?: string; parameters?: Fields;
  reference_image_paths?: string[]; job_id?: string;
};
type ToolContext = {
  host: { getAgentDirImpl(): string };
  z: {
    object(shape: Fields): unknown;
    string(): { min(length: number): unknown; optional(): { describe(description: string): unknown } };
    record(schema: unknown): { optional(): unknown };
    unknown(): unknown;
    array(schema: unknown): { max(length: number): { optional(): unknown } };
  };
  defineCommunicateTool(options: Fields, tool: {
    id: string; name: string; description: string; parameters: unknown;
    describeActivity(args: VideoArgs): { detail: string };
    execute(ctx: { signal?: AbortSignal }, args: VideoArgs, deps: { toolCallId?: string }): Promise<string>;
  }): unknown;
};

function snapshot<T>(directory: string, filename: string, fallback: T): T {
  try { return JSON.parse(readFileSync(join(directory, filename), 'utf8')); }
  catch (error) { if (isObject(error) && error.code === 'ENOENT') return fallback; throw error; }
}

/** Decorate the original attachment store; preserve uploads, previews, image cards and source accessors. */
export async function createLocalServiceRuntime(directory: string,
  { call, local = false }: { call?: MediaCall | null; local?: boolean } = {}) {
  call ??= local ? null : await internalMediaClient();
  const media = call ? remoteMediaServices(call) : await new MediaServices(directory).load();
  const web = call ? remoteWebServices(call) : new WebServices(directory);
  const mediaConfig = () => snapshot(directory, 'media.json', mediaDefaults);
  const models = (kind: MediaKind) => mediaModels(mediaConfig(), kind);
  const enabled = (kind: MediaKind) => models(kind).some(item => item.id === mediaConfig().defaults[kind]);
  const describe = (kind: MediaKind) => describeMediaModels(models(kind));
  const available = (kind: WebKind, current?: ModelId) =>
    Boolean(webRoute(snapshot(directory, 'web-services.json', webDefaults), kind, typeof current === 'function' ? current() : current));
  const invoke = web.invoke.bind(web);
  return {
    media, web,
    createWebSearch: (options?: WebOptions) => webTool(invoke, 'search', options, available),
    createWebFetch: (options?: WebOptions) => webTool(invoke, 'fetch', options, available),
    videoAnalysisEnabled: (kind: Parameters<typeof createVideoAnalysisSession>[1]) => enabled(kind),
    createVideoSession: (kind: Parameters<typeof createVideoAnalysisSession>[1], onRequestId?: (id: string) => void) => createVideoAnalysisSession(media, kind, onRequestId),
    decorateAttachments<T extends Attachments>(original: T) {
      return { ...original,
        createGenerateImageService(options: ImageOptions) {
          const additionalTools = ({ host, defineCommunicateTool, z }: ToolContext) => {
            if (!enabled('video')) return [];
            return [defineCommunicateTool({}, {
              id: 'PLATFORM_ACTION', name: 'GenerateVideo',
              description: `Generate a video with a configured Host model. The saved path can be attached with SendToUser.\n${describe('video')}`,
              parameters: z.object({ description: z.string().min(1), model: z.string().optional(),
                aspect_ratio: z.string().optional(), parameters: z.record(z.unknown()).optional(),
                reference_image_paths: z.array(z.string()).max(10).optional(),
                job_id: z.string().optional().describe('Resume a previously submitted job with the same arguments.') }),
              describeActivity: args => ({ detail: args.description.slice(0, 120) }),
              execute: async (ctx, args, deps) => {
                const references = [];
                for (const path of args.reference_image_paths ?? []) {
                  const image = await original.readImage({ path });
                  const match = /^data:(image\/[a-z]+);base64,(.+)$/.exec(image?.dataUrl ?? '');
                  check(match, 400, 'Reference must be an image attachment on this Host');
                  references.push({ mimeType: match[1], data: match[2] });
                }
                const result = await media.generate('video', { prompt: args.description, model: args.model,
                  aspectRatio: args.aspect_ratio, parameters: args.parameters, references },
                  { requestId: deps.toolCallId, jobId: args.job_id, signal: ctx.signal });
                const files = [];
                for (const output of result.outputs) {
                  const extension = output.mimeType === 'video/webm' ? 'webm' : 'mp4';
                  const stored = await original.ingestBytes(host.getAgentDirImpl(), `video-${result.jobId}.${extension}`, new Uint8Array(output.bytes));
                  files.push(stored.absolutePath);
                }
                return JSON.stringify({ jobId: result.jobId, model: result.modelId, files,
                  instruction: 'Attach the generated video files with SendToUser.' });
              },
            })];
          };
          return Object.assign(media.createGenerateImageService(options), {
            available: () => enabled('image'), describeModels: () => describe('image'), additionalTools,
          });
        },
        async generateAvatarImage(description: string) {
          const result = await media.generate('image', { prompt: description });
          return { imageBase64: result.outputs[0].bytes.toString('base64'), mimeType: result.outputs[0].mimeType };
        },
      };
    },
  };
}
