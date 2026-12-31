import { existsSync } from 'node:fs';

/** A Homebrew keg path: `<prefix>/Cellar/<formula>/<version>/<rest>`. */
const CELLAR = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/;

/**
 * The node binary a child of Keel starts with (REQ-GATE-124). `process.execPath` of a Homebrew node is the versioned keg
 * path (`Cellar/node@24/<version>/bin/node`), which `brew upgrade` deletes, so a Keel process that runs across an upgrade
 * could start no child (BUI-2956). The formula's `opt` link follows the upgrade: `<prefix>/opt/<formula>/<rest>` when that
 * file exists, else `execPath` unchanged.
 */
export function nodeBin(execPath = process.execPath) {
  const keg = CELLAR.exec(execPath);
  if (!keg) return execPath;
  const [, prefix, formula, rest] = keg;
  const opt = `${prefix}/opt/${formula}/${rest}`;
  return existsSync(opt) ? opt : execPath;
}
