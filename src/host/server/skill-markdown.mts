import { isAlias, isScalar, parseDocument } from 'yaml';

function readScalar(document: ReturnType<typeof parseDocument>, key: string): unknown {
  const node = document.get(key, true);
  const scalar = isAlias(node) ? node.resolve(document) : node;
  return isScalar(scalar) ? scalar.value : undefined;
}

export function readSkillMarkdown(markdown: unknown) {
  const text = String(markdown ?? '');
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
  if (frontmatter?.index !== 0) return { name: '', description: '', body: text, disableModelInvocation: false };
  const document = parseDocument(frontmatter[1]);
  const ok = document.errors.length === 0;
  const rawName = ok ? readScalar(document, 'name') : undefined;
  const rawDescription = ok ? readScalar(document, 'description') : undefined;
  return {
    name: typeof rawName === 'string' ? rawName.replace(/[\r\n]+/g, ' ').trim().slice(0, 100) : '',
    description: typeof rawDescription === 'string' ? rawDescription.replace(/[\r\n]+/g, ' ').trim().slice(0, 2000) : '',
    body: text.slice(frontmatter[0].length),
    disableModelInvocation: ok && readScalar(document, 'disable-model-invocation') === true,
  };
}
