"""One bounded metadata pass. Only changed files and cold search candidates are opened."""
import hashlib
import json
import os
import re
import runpy
import stat
import sys

opened = runpy.run_path(sys.argv[1])['opened']
request = json.load(sys.stdin)
known = request['known']
extensions = set(request['extensions'])
exclude = set(request['exclude'])
ignored = {'vendor', 'node_modules', 'target', 'dist', 'build', 'coverage', '__pycache__',
           'venv', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'}
sensitive = re.compile(r'(^|[._-])(secrets?|credentials?|passwords?|tokens?|private[-_]?key|env)([._-]|$)', re.I)
entries = total = count = skipped = 0


def emit(record, data=b''):
    sys.stdout.buffer.write(json.dumps(record, ensure_ascii=False).encode() + b'\n' + data)


def stamp(info):
    return ':'.join(str(n) for n in (info.st_dev, info.st_ino, info.st_mode, info.st_size,
                                      info.st_mtime_ns, info.st_ctime_ns))


def walk(parent, prefix, depth):
    global entries, total, count, skipped
    names = []
    with os.scandir(parent) as listing:
        for entry in listing:
            entries += 1
            if entries > 50000:
                sys.exit(2)
            name = entry.name
            if name.startswith('.') or name in ignored or sensitive.search(name):
                continue
            if '\\' in name or any(ord(c) < 32 or 0xd800 <= ord(c) <= 0xdfff for c in name):
                skipped += 1
                continue
            names.append(name)
    for name in sorted(names):
        path = prefix + name
        if path in exclude:
            continue
        if len(path.encode()) > 1024 or depth > 48:
            sys.exit(2)
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            with opened(parent, name, info, True) as (child, _):
                walk(child, path + '/', depth + 1)
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            skipped += 1
            continue
        if os.path.splitext(name)[1].lower() not in extensions:
            continue
        if info.st_size > 1048576 or not info.st_mode & 0o444:
            skipped += 1
            continue
        count += 1
        total += info.st_size
        if count > 8192 or total > 16777216:
            sys.exit(2)
        key = hashlib.sha256(path.encode()).hexdigest()
        version = stamp(info)
        if known.get(key) == version:
            emit([path, version, None])
            continue
        with opened(parent, name, info) as (fd, current):
            if stamp(current) != version:
                sys.exit(3)
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                data = stream.read(info.st_size + 1)
            if len(data) != info.st_size or stamp(os.fstat(fd)) != version:
                sys.exit(3)
        emit([path, version, len(data)], data)


walk(3, '', 0)
emit([None, entries, skipped])
