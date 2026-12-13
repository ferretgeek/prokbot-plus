// wrapPreload() supplies this module from the selected, verified desktop package.
export const methods: string[];
export const edges: Record<string, string[]>;
export default function preload(require: (name: string) => unknown, process: {
  platform: string; type: string; argv: string[]; env: object; versions: object;
}): void;
