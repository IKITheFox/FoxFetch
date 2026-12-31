import type { Plugin } from 'vite';
import ts from 'typescript';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const proofArchives = new Map([
  ['bilibili-main-proof.js', 'main-proof-before-private-wrapper.js'],
  ['bilibili-main-consumed-proof.js', 'main-consumed-proof-before-private-wrapper.js'],
]);

/** Keep the scripting completion value, but do not bind it to a page-visible
 * global var/accessor. This transform runs AFTER WXT's normal IIFE footer. */
export function privateMainProofCompletionCode(code: string): string {
  if (code.includes('//# sourceMappingURL='))
    throw new Error('MAIN proof private completion needs an explicitly adjusted source map');
  const source = ts.createSourceFile(
    'bilibili-main-proof.js',
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  if (
    (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics
      .length
  )
    throw new Error('Cannot parse MAIN proof completion');
  const statements = source.statements.filter((statement) => !ts.isEmptyStatement(statement));
  const last = statements.at(-1);
  if (!last || !ts.isExpressionStatement(last) || !ts.isIdentifier(last.expression))
    throw new Error('Unexpected MAIN proof completion footer');
  const completion = last.expression.text;
  const declared = statements.some(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === completion,
      ),
  );
  if (!declared) throw new Error('MAIN proof footer is not a locally declared bundle value');
  return `(() => {\n${code}\nreturn ${completion};\n})();\n`;
}

/** Only used for optional build evidence. Never create through a junction. */
function proofDirectory(requested: string): string {
  const directory = path.resolve(requested);
  const windows = process.platform === 'win32';
  const root = windows
    ? 'E:\\CodeX\\Doc\\Backup\\Browser-Ext\\FoxFetch'
    : path.parse(directory).root;
  const relative = path.relative(root, directory);
  if (
    !relative ||
    path.isAbsolute(relative) ||
    (windows && !/^e:[\\/]/iu.test(requested)) ||
    relative
      .split(path.sep)
      .some(
        (part) =>
          part === '..' ||
          (windows &&
            (/[:. ]$/u.test(part) ||
              part.includes(':') ||
              /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))),
      )
  )
    throw new Error('Expected a physical proof directory under the test root');

  let current = path.parse(directory).root;
  let insideRoot = !windows;
  for (const part of directory.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    if (!lstatSync(current, { throwIfNoEntry: false })) {
      // Parent directories of the local E: root must already exist.
      if (!insideRoot)
        throw new Error('Missing physical proof directory');
      try {
        mkdirSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const stat = lstatSync(current);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      path.relative(current, realpathSync.native(current))
    )
      throw new Error('Expected a physical proof directory');
    if (!insideRoot && path.relative(root, current) === '') insideRoot = true;
  }
  return directory;
}

export function privateMainProofCompletion(options: { auditDirectory?: string } = {}): Plugin {
  return {
    name: 'foxfetch:private-main-proof-completion',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk' || !chunk.isEntry) continue;
          const archive = proofArchives.get(chunk.fileName);
          if (!archive) continue;
          if (chunk.map)
            throw new Error(
              'MAIN proof private completion cannot silently retain a stale source map',
            );
          const original = chunk.code;
          const wrapped = privateMainProofCompletionCode(original);
          if (options.auditDirectory) {
            const directory = proofDirectory(options.auditDirectory);

            const file = path.join(directory, archive);
            const existing = lstatSync(file, { throwIfNoEntry: false });
            if (existing) {
              if (
                !existing.isFile() ||
                existing.isSymbolicLink() ||
                existing.nlink !== 1 ||
                path.relative(file, realpathSync.native(file))
              )
                throw new Error('Expected an independent proof file');
              if (readFileSync(file, 'utf8') !== original)
                throw new Error('MAIN proof build audit already belongs to different input');
            } else writeFileSync(file, original, { flag: 'wx' });
          }
          chunk.code = wrapped;
        }
      },
    },
  };
}
