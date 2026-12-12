"""Build only the locked native addon; rehearse npm pack and a clean consumer."""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile


NAME = 'pty-manager'
WORKER = 'dist/pty-worker.js'
FILES = dict.fromkeys((
    'LICENSE', 'README.md', 'package.json', 'dist/index.d.mts', 'dist/index.d.ts',
    'dist/index.js', 'dist/index.js.map', 'dist/index.mjs', 'dist/index.mjs.map',
), 0o644) | {WORKER: 0o755}
RANGES = {'adapter-types': '^0.2.0', 'node-pty': '^1.0.0'}
# Consumer resolution from the locally qualified archive. This deliberately
# exercises adapter-types 0.2.1, whereas pnpm-lock.yaml tests 0.2.0 in the repo.
CLOSURE = {
    'adapter-types': ('0.2.1',
                      'IdA9om1M/GGHGB08RHd68sq+BDwgVdThA3ZoewzoGGOQjHgq1KNZNUQk7eVGqw+qtMA/ceYy9GjXLo++7IoReA=='),
    'node-addon-api': ('7.1.1',
                       '5m3bsyrjFWE1xf7nz7YXdN4udnVtXK6/Yfgn5qnahL6bCkf2yKt4k3nuTKAtT4r3IG8JNR2ncsIMdZuAzJjHQQ=='),
    'node-pty': ('1.1.0',
                 '20JqtutY6JPXTUnL0ij1uad7Qe1baT46lyolh2sSENDd4sTzKZ4nmAFkeAARDKwmlLjPx6XKRlwRUxwjOy+lUg=='),
}


def need(condition, message):
    if not condition:
        raise SystemExit(message)


def run(args, *, cwd, env=None, capture=False):
    print('+', *args, flush=True)
    return subprocess.run(args, cwd=cwd, env=env, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def native(root, env=None):
    # node-pty 1.1.0 ships Darwin prebuilds, but not Linux prebuilds. Use the
    # pinned Node distribution's headers and bundled node-gyp, not a download.
    platform, arch, executable = json.loads(run([
        'node', '-p', 'JSON.stringify([process.platform,process.arch,process.execPath])',
    ], cwd=root, env=env, capture=True))
    addon = (root / 'node_modules/node-pty').resolve(strict=True)
    need(addon.is_relative_to(root / 'node_modules'), 'node-pty resolved outside node_modules')
    need(json.loads((addon / 'package.json').read_bytes())['version'] == CLOSURE['node-pty'][0],
         'unexpected node-pty version')
    if platform == 'linux':
        prefix = Path(executable).parent.parent
        need((prefix / 'include/node/node.h').is_file(), 'pinned Node headers are missing')
        gyp = prefix / 'lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js'
        run(['node', gyp, 'rebuild', f'--nodedir={prefix}', '--jobs=2'], cwd=addon, env=env)
        binary = addon / 'build/Release/pty.node'
    else:
        need(platform == 'darwin', f'unsupported CI platform: {platform}')
        binary = addon / 'prebuilds' / f'{platform}-{arch}' / 'pty.node'
    need(binary.is_file(), f'node-pty native binary missing for {platform}-{arch}')


def verify_pack(root, scratch, reports):
    need(len(reports) == 1, 'npm pack must return exactly one package')
    report = reports[0]
    manifest = json.loads((root / 'package.json').read_bytes())
    version = manifest.get('version', '')
    need(re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version), 'expected a stable package version')
    expected = {
        'name': NAME, 'main': 'dist/index.js', 'module': 'dist/index.mjs',
        'types': 'dist/index.d.ts', 'bin': {'pty-worker': f'./{WORKER}'},
        'exports': {
            '.': {'types': './dist/index.d.ts', 'import': './dist/index.mjs', 'require': './dist/index.js'},
            './worker': {'require': f'./{WORKER}'},
        },
        'files': ['dist', 'README.md', 'LICENSE'], 'dependencies': RANGES,
        'engines': {'node': '>=18'},
        'repository': {'type': 'git', 'url': 'https://github.com/HaruHunab1320/pty-manager.git'},
    }
    for key, value in expected.items():
        need(manifest.get(key) == value, f'package manifest mismatch: {key}')
    for key in ('private', 'publishConfig', 'bundleDependencies', 'bundledDependencies',
                'optionalDependencies', 'peerDependencies'):
        need(key not in manifest, f'unexpected package manifest field: {key}')
    filename = f'{NAME}-{version}.tgz'
    need((report['name'], report['version'], report['id'], report['filename']) ==
         (NAME, version, f'{NAME}@{version}', filename), 'npm pack identity mismatch')
    entries = report['files']
    paths = sorted(entry['path'] for entry in entries)
    need(paths == sorted(FILES) and report['entryCount'] == len(FILES),
         f'npm pack file list mismatch: {paths}')
    archive = scratch / filename
    raw = archive.read_bytes()
    sri = 'sha512-' + base64.b64encode(hashlib.sha512(raw).digest()).decode('ascii')
    need(report['integrity'] == sri and report['size'] == len(raw), 'npm pack SRI/size mismatch')
    need((root / 'dist').is_dir() and not (root / 'dist').is_symlink(), 'nonphysical dist directory')
    contents = {}
    with tarfile.open(archive, 'r:gz') as package:
        members = package.getmembers()
        need(sorted(member.name for member in members) == sorted(f'package/{p}' for p in FILES),
             'tar member list mismatch')
        meta = {entry['path']: entry for entry in entries}
        for member in members:
            path = member.name.removeprefix('package/')
            source = root / path
            need(member.type == tarfile.REGTYPE and stat.S_ISREG(source.lstat().st_mode),
                 f'non-regular tar/build member: {path}')
            need(member.mode == meta[path]['mode'] == FILES[path] == stat.S_IMODE(source.stat().st_mode),
                 f'tar/build mode mismatch: {path}')
            stream = package.extractfile(member)
            if stream is None:
                raise SystemExit(f'unreadable tar member: {path}')
            with stream:
                body = stream.read()
            need(member.size == meta[path]['size'] == len(body) and body == source.read_bytes(),
                 f'tar/build byte mismatch: {path}')
            contents[path] = body
    need(contents[WORKER].startswith(b'#!/usr/bin/env node\n'), 'worker shebang mismatch')
    print(f'Pack verified: {filename}; {len(FILES)} files; SHA-256 {hashlib.sha256(raw).hexdigest()}; {sri}',
          flush=True)
    return version, archive, sri, contents


def install_and_test(root, scratch, version, archive, sri, contents, env):
    consumer = scratch / 'consumer'
    consumer.mkdir()
    file_ref = f'file:../{archive.name}'
    manifest = {'name': 'pty-ci-consumer', 'version': '0.0.0', 'dependencies': {NAME: file_ref}}
    packages = {'': manifest, f'node_modules/{NAME}': {
        'version': version, 'resolved': file_ref, 'integrity': sri,
        'dependencies': RANGES, 'bin': {'pty-worker': WORKER},
    }}
    for name, (pinned, digest) in CLOSURE.items():
        record = {
            'version': pinned, 'integrity': f'sha512-{digest}',
            'resolved': f'https://registry.npmjs.org/{name}/-/{name}-{pinned}.tgz',
        }
        packages[f'node_modules/{name}'] = (
            {**record, 'dependencies': {'node-addon-api': '^7.1.0'}} if name == 'node-pty' else record
        )
    lock = {**{key: manifest[key] for key in ('name', 'version')},
            'lockfileVersion': 3, 'requires': True, 'packages': packages}
    (consumer / 'package.json').write_text(json.dumps(manifest))
    lockfile = consumer / 'package-lock.json'
    lockfile.write_text(json.dumps(lock))
    run(['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], cwd=consumer, env=env)
    need(json.loads(lockfile.read_bytes()) == lock, 'consumer lockfile changed')
    modules = consumer / 'node_modules'
    installed = modules / NAME
    for directory in (modules, installed, installed / 'dist'):
        need(stat.S_ISDIR(directory.lstat().st_mode), f'nonphysical installed directory: {directory.name}')
    installed_lock = json.loads((modules / '.package-lock.json').read_bytes())['packages']
    need(installed_lock.keys() == packages.keys() - {''}, 'installed dependency closure mismatch')
    for name, record in installed_lock.items():
        need(all(record[key] == packages[name][key] for key in ('version', 'resolved', 'integrity')),
             f'installed lock mismatch: {name}')
    for name, (pinned, _) in CLOSURE.items():
        pkg = modules / name
        need(stat.S_ISDIR(pkg.lstat().st_mode), f'nonphysical installed dependency: {name}')
        need(json.loads((pkg / 'package.json').read_bytes())['version'] == pinned,
             f'installed dependency mismatch: {name}')
    paths = {entry.name for entry in installed.iterdir()} - {'dist'}
    paths.update(f'dist/{entry.name}' for entry in (installed / 'dist').iterdir())
    need(paths == FILES.keys(), 'installed package file list mismatch')
    for name, body in contents.items():
        path = installed / name
        mode = path.lstat().st_mode
        need(stat.S_ISREG(mode) and stat.S_IMODE(mode) == FILES[name] and path.read_bytes() == body,
             f'installed tarball bytes/mode mismatch: {name}')
    need((modules / '.bin/pty-worker').resolve(strict=True) == installed / WORKER,
         'npm did not link the installed worker bin')

    native(consumer, env)
    tests = [root / '.github/scripts/installed-native.test.mjs',
             root / 'tests/build-output/question-contract.test.mjs']
    for test in tests:
        shutil.copyfile(test, consumer / test.name)
    run(['node', '--test', '--test-timeout=10000', *(test.name for test in tests)], cwd=consumer,
        env={**env, 'PTY_CONTRACT_PACKAGE': str(installed)})


def main():
    need(sys.argv[1:] in (['native'], ['rehearse']), 'usage: package-ci.py native|rehearse')
    root = Path.cwd().resolve()
    os.umask(0o022)
    if sys.argv[1] == 'native':
        native(root)
        return
    with tempfile.TemporaryDirectory(prefix='pty-package-ci-', dir=os.environ.get('RUNNER_TEMP')) as tmp:
        scratch = Path(tmp).resolve()
        need(not scratch.is_relative_to(root), 'consumer scratch must be outside the checkout')
        env = {key: value for key, value in os.environ.items() if not key.lower().startswith('npm_config_')}
        for key in ('NODE_PATH', 'NODE_OPTIONS', 'NODE_AUTH_TOKEN', 'NPM_TOKEN'):
            env.pop(key, None)
        env.update(
            npm_config_userconfig=str(scratch / 'user.npmrc'),
            npm_config_globalconfig=str(scratch / 'global.npmrc'),
            npm_config_cache=os.environ.get('npm_config_cache', str(scratch / 'npm-cache')),
            npm_config_offline=os.environ.get('npm_config_offline', 'false'),
        )
        reports = json.loads(run(['npm', 'pack', '--offline', '--ignore-scripts', '--json',
                                  '--pack-destination', scratch], cwd=root, env=env, capture=True))
        install_and_test(root, scratch, *verify_pack(root, scratch, reports), env)


if __name__ == '__main__':
    main()
