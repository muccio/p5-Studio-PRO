const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: 'inherit' });
}

function isMachOBinary(filePath, stat) {
  if (!stat.isFile()) return false;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.node' || ext === '.dylib' || ext === '.so') return true;
  if ((stat.mode & 0o111) !== 0) {
    // Check Mach-O magic bytes so shell scripts aren't treated awkwardly if needed
    try {
      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(4);
      fs.readSync(fd, buf, 0, 4, 0);
      fs.closeSync(fd);
      const magic = buf.readUInt32BE(0);
      return (
        magic === 0xfeedface ||
        magic === 0xcefaedfe ||
        magic === 0xfeedfacf ||
        magic === 0xcffaedfe ||
        magic === 0xcafebabe ||
        magic === 0xbebafeca
      );
    } catch (_) {
      return false;
    }
  }
  return false;
}

function signUnpackedBinaries(dir) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      signUnpackedBinaries(full);
    } else {
      try {
        const stat = fs.statSync(full);
        if (isMachOBinary(full, stat)) {
          run('codesign', ['--force', '--sign', '-', full]);
        }
      } catch (_) {}
    }
  }
}

function signFrameworks(frameworksDir) {
  if (!fs.existsSync(frameworksDir)) return;
  const entries = fs.readdirSync(frameworksDir, { withFileTypes: true });

  // 1. Sign nested helpers & dylibs inside .framework bundles first
  for (const entry of entries) {
    if (!entry.name.endsWith('.framework')) continue;
    const fwPath = path.join(frameworksDir, entry.name);
    const librariesDir = path.join(fwPath, 'Versions', 'A', 'Libraries');
    if (fs.existsSync(librariesDir)) {
      for (const lib of fs.readdirSync(librariesDir)) {
        const libPath = path.join(librariesDir, lib);
        if (fs.statSync(libPath).isFile() && !fs.lstatSync(libPath).isSymbolicLink()) {
          run('codesign', ['--force', '--sign', '-', libPath]);
        }
      }
    }
    const helpersDir = path.join(fwPath, 'Versions', 'A', 'Helpers');
    if (fs.existsSync(helpersDir)) {
      for (const h of fs.readdirSync(helpersDir)) {
        const hPath = path.join(helpersDir, h);
        if (!fs.lstatSync(hPath).isSymbolicLink()) {
          run('codesign', ['--force', '--deep', '--sign', '-', hPath]);
        }
      }
    }
  }

  // 2. Sign every .framework and helper .app inside Contents/Frameworks
  for (const entry of entries) {
    if (entry.name.endsWith('.framework') || entry.name.endsWith('.app')) {
      const target = path.join(frameworksDir, entry.name);
      run('codesign', ['--force', '--deep', '--sign', '-', target]);
    }
  }
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') {
    return;
  }

  const productFilename = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${productFilename}.app`);
  if (!fs.existsSync(appPath)) {
    throw new Error(`[afterPack] Expected .app bundle not found at ${appPath}`);
  }

  console.log(`[afterPack] Cleaning xattrs and applying valid deep ad-hoc signature to ${appPath}`);
  run('xattr', ['-cr', appPath]);

  // Sign native modules & executables inside app.asar.unpacked (ffmpeg, @napolab/texture-bridge, etc.)
  signUnpackedBinaries(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked'));

  // Sign Electron frameworks & helper apps inside-out
  signFrameworks(path.join(appPath, 'Contents', 'Frameworks'));

  // Sign main app bundle (creates valid CodeResources seal + Info.plist binding)
  run('codesign', ['--force', '--deep', '--sign', '-', appPath]);

  // Strictly verify signature before DMG packaging
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
  console.log(`[afterPack] Verified valid ad-hoc signature on ${appPath}`);
};
