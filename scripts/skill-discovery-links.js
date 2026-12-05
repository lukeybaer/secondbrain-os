#!/usr/bin/env node
'use strict';

// Links every skill that ships a both-surface discovery installer
// (skills/<domain>/<name>/scripts/install-discovery-links.ps1) into the user's
// Claude and Codex skill folders. The PC's desktop release runs this after it
// moves the runtime pointer, so a skill built by a cloud task is found on the
// PC without anyone running its installer there. (Nov 21 2026: a cloud task
// could not close because its skill's PC links were nobody's job, and it kept
// trying to reach the PC.)
//
// A link points through the runtime pointer, so it follows every later
// release. Only a missing link is created. Anything already there (a real
// folder, a link that points somewhere else) is left alone and reported.

const fs = require('fs');
const os = require('os');
const path = require('path');

const INSTALLER = path.join('scripts', 'install-discovery-links.ps1');

function folders(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function discoverableSkills(runtimeRoot) {
  const skillsRoot = path.join(runtimeRoot, 'skills');
  const out = [];
  for (const domain of folders(skillsRoot)) {
    for (const name of folders(path.join(skillsRoot, domain))) {
      const dir = path.join(skillsRoot, domain, name);
      if (fs.existsSync(path.join(dir, 'SKILL.md')) && fs.existsSync(path.join(dir, INSTALLER))) {
        out.push({ name, dir });
      }
    }
  }
  return out;
}

function samePath(a, b) {
  const clean = (value) => path.resolve(String(value)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean(a).toLowerCase() === clean(b).toLowerCase() : clean(a) === clean(b);
}

function whatIsThere(linkPath) {
  let stat;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    return null;
  }
  if (!stat.isSymbolicLink()) return { real: true };
  try {
    return { target: fs.readlinkSync(linkPath) };
  } catch {
    return { target: '' };
  }
}

function ensureSkillDiscoveryLinks({ runtimeRoot, homes }) {
  const result = { created: [], kept: [], left: [] };
  for (const skill of discoverableSkills(runtimeRoot)) {
    for (const home of homes) {
      if (!fs.existsSync(home)) continue;
      const linkPath = path.join(home, 'skills', skill.name);
      const found = whatIsThere(linkPath);
      if (!found) {
        fs.mkdirSync(path.dirname(linkPath), { recursive: true });
        fs.symlinkSync(skill.dir, linkPath, 'junction');
        result.created.push(linkPath);
      } else if (!found.real && samePath(found.target, skill.dir)) {
        result.kept.push(linkPath);
      } else {
        result.left.push({
          path: linkPath,
          reason: found.real ? 'a real folder is there' : `the link points at ${found.target}`,
        });
      }
    }
  }
  return result;
}

function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const result = ensureSkillDiscoveryLinks({
    runtimeRoot: option(argv, '--runtime', path.join(os.homedir(), 'sb-runtime', 'amy-code')),
    homes: [
      option(argv, '--claude-home', path.join(os.homedir(), '.claude')),
      option(argv, '--codex-home', path.join(os.homedir(), '.codex')),
    ],
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

module.exports = { discoverableSkills, ensureSkillDiscoveryLinks };
