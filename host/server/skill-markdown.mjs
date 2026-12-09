import { isAlias, isScalar, parseDocument } from 'yaml';

export function readSkillMarkdown(markdown) {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(markdown);
  if (frontmatter?.index !== 0) return { body: markdown, disableModelInvocation: false };
  const document = parseDocument(frontmatter[1]);
  const flag = document.get('disable-model-invocation', true);
  const scalar = isAlias(flag) ? flag.resolve(document) : flag;
  return {
    body: markdown.slice(frontmatter[0].length),
    disableModelInvocation: document.errors.length === 0 && isScalar(scalar) && scalar.value === true,
  };
}
