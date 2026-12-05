// Run with Node 22+. Only the listed settings go into the Apps Script project.
const {existsSync, mkdirSync, readFileSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const {parseEnv} = require('node:util');

function build(envText) {
  const {GMAIL_MAILBOX, FASTMAIL_ZIP_PREFIX, TIME_ZONE} = parseEnv(envText);
  const settings = JSON.stringify({GMAIL_MAILBOX, FASTMAIL_ZIP_PREFIX});
  const source = readFileSync(join(__dirname, 'Code.gs'), 'utf8');
  const manifest = JSON.parse(readFileSync(join(__dirname, 'appsscript.json'), 'utf8'));
  if (TIME_ZONE) manifest.timeZone = TIME_ZONE;
  return {code:'const IMPORT_SETTINGS = ' + settings + ';\n\n' + source, manifest};
}

if (require.main === module) {
  const path = join(__dirname, '.env');
  const {code, manifest} = build(existsSync(path) ? readFileSync(path, 'utf8') : '');
  const out = join(__dirname, 'dist');
  mkdirSync(out, {recursive:true});
  writeFileSync(join(out, 'Code.gs'), code);
  writeFileSync(join(out, 'appsscript.json'), JSON.stringify(manifest, null, 2) + '\n');
}

module.exports = {build};
