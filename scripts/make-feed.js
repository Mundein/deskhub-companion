'use strict';
// ---------------------------------------------------------------------------
// Build the self-update feed: a plain static folder that any HTTP
// server can serve, holding the release files plus the latest*.yml
// metadata electron-updater's generic provider reads.
//
//   node scripts/make-feed.js <feed-dir> [--allow-win-zip]
//
// For each platform artifact found in dist/ for the current version
// it writes the matching metadata file and copies the artifact in:
//   DeskHub-Companion-<v>-linux-x64.zip  -> latest-linux.yml
//   DeskHub-Companion-<v>-mac-*.zip      -> latest-mac.yml
//   DeskHub-Companion-<v>-win-x64.zip    -> latest.yml  (guarded, below)
// The yml carries the version, the file name, its size and its
// SHA-512 (base64). The updater verifies the hash after download, so
// the feed needs no signing of its own.
//
// THE WINDOWS GUARD (v1.3.0). On Windows, electron-updater can only
// install an NSIS installer: it runs the downloaded file as an .exe.
// A latest.yml that names the portable zip lets a running copy
// download the update and then fail to install it, with nothing to
// say so. Once the installer is the delivery vehicle, its latest.yml
// comes from electron-builder (built on the Windows machine and checked
// for size and sha512 at release). Running this script must not quietly
// replace it with a zip-named one. So the script REFUSES to write a
// Windows latest.yml naming a zip when any of these holds:
//   - package.json declares "deskhub": { "windowsDelivery": "nsis" };
//   - dist/ holds the installer (DeskHub-Companion-Setup-<v>.exe);
//   - the feed's current latest.yml names an .exe.
// It then writes nothing at all and exits 2. Passing --allow-win-zip
// overrides the guard, for a deliberate zip-only feed.
//
// planFeed() decides everything from file names and the current feed
// yml text. It touches no files, so the test suite can pin the guard.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');

// Pure: what the feed run would do.
//   version            the release version
//   distNames          file names in dist/
//   windowsDelivery    package.json deskhub.windowsDelivery ('nsis' | other)
//   currentLatestYml   text of the feed's current latest.yml, or null
//   allowWinZip        the --allow-win-zip override
// Returns { writes: [{ yml, file }], copies: [file], notes: [], refusal }.
// When `refusal` is set, the caller must write nothing.
function planFeed({ version, distNames, windowsDelivery, currentLatestYml, allowWinZip = false }) {
  const find = (re) => distNames.find((n) => re.test(n));
  const esc = version.replace(/\./g, '\\.');
  const win = find(new RegExp(`^DeskHub-Companion-${esc}-win-x64\\.zip$`));
  const installer = find(new RegExp(`^DeskHub-Companion-Setup-${esc}\\.exe$`));
  const linux = find(new RegExp(`^DeskHub-Companion-${esc}-linux-x64\\.zip$`));
  const macs = distNames.filter((n) => new RegExp(`^DeskHub-Companion-${esc}-mac-.+\\.zip$`).test(n));
  const plan = { writes: [], copies: [], notes: [], refusal: null };

  if (win) {
    const reasons = [];
    if (windowsDelivery === 'nsis') reasons.push('package.json declares deskhub.windowsDelivery = "nsis"');
    if (installer) reasons.push(`dist/ holds the installer ${installer}`);
    if (currentLatestYml && /^path:\s*\S+\.exe\s*$/m.test(currentLatestYml)) {
      reasons.push('the feed\'s current latest.yml names an installer (.exe)');
    }
    if (reasons.length && !allowWinZip) {
      plan.refusal = `refusing to write a Windows latest.yml naming ${win}: the NSIS installer is the `
        + `Windows delivery vehicle (${reasons.join('; ')}). A zip-named latest.yml would break Windows `
        + 'self-update silently. Publish the installer with electron-builder\'s own latest.yml, or pass '
        + '--allow-win-zip if a zip-only feed is really intended. Nothing was written.';
      return plan;
    }
    plan.writes.push({ yml: 'latest.yml', file: win });
    if (reasons.length) plan.notes.push(`--allow-win-zip: overriding the Windows guard (${reasons.join('; ')})`);
  } else {
    plan.notes.push('no Windows zip in dist: latest.yml left alone');
  }
  if (linux) plan.writes.push({ yml: 'latest-linux.yml', file: linux });
  else plan.notes.push('no Linux zip in dist: latest-linux.yml skipped');
  if (macs.length) {
    // latest-mac.yml names one file: the arm64 build when both exist
    // (current Macs). The x64 zip stays in the feed folder for anyone
    // who needs it by name.
    const primary = macs.find((n) => n.includes('arm64')) || macs[0];
    for (const m of macs) if (m !== primary) plan.copies.push(m);
    plan.writes.push({ yml: 'latest-mac.yml', file: primary });
  } else plan.notes.push('no Mac zip in dist: latest-mac.yml skipped');
  return plan;
}

function sha512Base64(file) {
  const hash = crypto.createHash('sha512');
  hash.update(fs.readFileSync(file));
  return hash.digest('base64');
}

function ymlFor(version, dist, fileName) {
  const src = path.join(dist, fileName);
  const size = fs.statSync(src).size;
  const sha512 = sha512Base64(src);
  return {
    size,
    text: [
      `version: ${version}`,
      'files:',
      `  - url: ${fileName}`,
      `    sha512: ${sha512}`,
      `    size: ${size}`,
      `path: ${fileName}`,
      `sha512: ${sha512}`,
      `releaseDate: '${new Date().toISOString()}'`,
      '',
    ].join('\n'),
  };
}

// Run the plan against real folders. Returns the process exit code.
function run(argv, { rootDir = root, log = console.log, error = console.error } = {}) {
  const args = argv.filter((a) => !a.startsWith('--'));
  const allowWinZip = argv.includes('--allow-win-zip');
  const feedDir = args[0];
  if (!feedDir) {
    error('usage: node scripts/make-feed.js <feed-dir> [--allow-win-zip]');
    return 1;
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const dist = path.join(rootDir, 'dist');
  let currentLatestYml = null;
  try { currentLatestYml = fs.readFileSync(path.join(feedDir, 'latest.yml'), 'utf8'); } catch { /* none yet */ }
  const plan = planFeed({
    version: pkg.version,
    distNames: fs.readdirSync(dist),
    windowsDelivery: pkg.deskhub && pkg.deskhub.windowsDelivery,
    currentLatestYml,
    allowWinZip,
  });
  if (plan.refusal) {
    error(plan.refusal);
    return 2;
  }
  fs.mkdirSync(feedDir, { recursive: true });
  for (const n of plan.notes) log(n);
  for (const f of plan.copies) {
    fs.copyFileSync(path.join(dist, f), path.join(feedDir, f));
    log(`copied ${f} (not the latest-mac.yml primary)`);
  }
  for (const w of plan.writes) {
    const y = ymlFor(pkg.version, dist, w.file);
    fs.copyFileSync(path.join(dist, w.file), path.join(feedDir, w.file));
    fs.writeFileSync(path.join(feedDir, w.yml), y.text); // yml after its file
    log(`${w.yml} -> ${w.file} (${y.size} bytes)`);
  }
  return 0;
}

if (require.main === module) process.exit(run(process.argv.slice(2)));

module.exports = { planFeed, run };
