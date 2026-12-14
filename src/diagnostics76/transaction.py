"""Stage UTF-8 replacements, verify snapshot identity, and publish by directory descriptor."""

import contextlib
import fcntl
import hashlib
import json
import os
import secrets
import stat
import sys

READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
DIR = READ | os.O_DIRECTORY
SKIP = {
    ".git", ".synklix", ".hg", ".svn", ".DS_Store", ".venv", "venv",
    "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache",
}
MAX_ENTRIES = 20000
MAX_FILE = 16 * 1024 * 1024
MAX_BYTES = 256 * 1024 * 1024


class Conflict(Exception):
    pass


class Limit(Exception):
    pass


class RollbackFailed(Exception):
    pass


def stamp(info):
    return [info.st_dev, info.st_ino, info.st_mode, info.st_size,
            info.st_nlink, info.st_uid, info.st_gid, info.st_mtime_ns, info.st_ctime_ns]


def regular(name, directory, info):
    if not stat.S_ISREG(info.st_mode):
        raise Conflict()
    fd = os.open(name, READ, dir_fd=directory)
    try:
        if stamp(os.fstat(fd)) != stamp(info):
            raise Conflict()
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            content = stream.read(info.st_size + 1)
        if len(content) != info.st_size or stamp(os.fstat(fd)) != stamp(info):
            raise Conflict()
        return content
    finally:
        os.close(fd)


def excluded(name, skip):
    return name in skip or name == '.env' or name.startswith('.env.')


def walk(root, replacements, skip, destination=None):
    """Fingerprint exactly the regular content copied into verification."""
    counters = [0, 0]
    content_hash = hashlib.sha256()
    revision = hashlib.sha256()
    found = {}
    owner_device = os.fstat(root).st_dev

    def record(digest, value):
        digest.update((json.dumps(value, separators=(',', ':'), ensure_ascii=True) + '\n').encode())

    def directory(fd, prefix, output, depth):
        info = os.fstat(fd)
        record(revision, ['directory', prefix, info.st_dev, info.st_ino, info.st_mode])
        record(content_hash, ['directory', prefix])
        names = []
        with os.scandir(fd) as listing:
            for entry in listing:
                counters[0] += 1
                if counters[0] > MAX_ENTRIES:
                    raise Limit()
                if not excluded(entry.name, skip):
                    names.append(entry.name)
        for name in sorted(names):
            try:
                name.encode('utf-8')
            except UnicodeEncodeError:
                # Non-UTF-8 names cannot be represented in the JSON protocol.
                continue
            path = prefix + '/' + name if prefix else name
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if info.st_dev != owner_device:
                continue
            target = os.path.join(output, name) if output is not None else None
            if stat.S_ISDIR(info.st_mode):
                if depth >= 32:
                    raise Limit()
                child = os.open(name, DIR, dir_fd=fd)
                try:
                    if not os.path.samestat(info, os.fstat(child)):
                        raise Conflict()
                    if target is not None:
                        os.mkdir(target, 0o700)
                    directory(child, path, target, depth + 1)
                finally:
                    os.close(child)
            elif stat.S_ISREG(info.st_mode):
                counters[1] += info.st_size
                if info.st_size > MAX_FILE or counters[1] > MAX_BYTES:
                    raise Limit()
                before = regular(name, fd, info)
                data = before
                if path in replacements:
                    expected, data = replacements[path]
                    if (before != expected or info.st_nlink != 1 or info.st_uid != os.geteuid()
                            or info.st_mode & (stat.S_ISUID | stat.S_ISGID)):
                        raise Conflict()
                    found[path] = stamp(info)
                record(revision, [path, stamp(info), hashlib.sha256(before).hexdigest()])
                mode = stat.S_IMODE(info.st_mode) & 0o777
                record(content_hash, [path, mode, hashlib.sha256(data).hexdigest()])
                if target is not None:
                    with open(target, 'xb') as stream:
                        stream.write(data)
                    os.chmod(target, mode)

    directory(root, '', destination, 0)
    if found.keys() != replacements.keys():
        raise Conflict()
    return revision.hexdigest(), content_hash.hexdigest(), found


def parent(root, path):
    fd = os.dup(root)
    dirs = path.split('/')[:-1]
    try:
        for name in dirs:
            child = os.open(name, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def temporary(fd, data, mode):
    name = '.synklix-edit-' + secrets.token_hex(16)
    tmp = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=fd)
    try:
        with os.fdopen(tmp, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
        return name
    except BaseException:
        os.unlink(name, dir_fd=fd)
        raise


def verify_root(root, base):
    current = os.stat(base, follow_symlinks=False)
    if not stat.S_ISDIR(current.st_mode) or not os.path.samestat(current, os.fstat(root)):
        raise Conflict()


def publish(root, base, changes, originals):
    with contextlib.ExitStack() as stack:
        plans = []
        applied = []

        def remove(fd, name):
            with contextlib.suppress(FileNotFoundError):
                os.unlink(name, dir_fd=fd)

        for path, (before, after) in changes.items():
            name = path.split('/')[-1]
            fd = parent(root, path)
            stack.callback(os.close, fd)
            mode = stat.S_IMODE(originals[path][2]) & 0o777
            new = temporary(fd, after, mode)
            stack.callback(remove, fd, new)
            old = temporary(fd, before, mode)
            stack.callback(remove, fd, old)
            plans.append((path, name, fd, new, old, after))

        try:
            for path, name, fd, new, old, after in plans:
                verify_root(root, base)
                current_parent = parent(root, path)
                try:
                    if not os.path.samestat(os.fstat(fd), os.fstat(current_parent)):
                        raise Conflict()
                finally:
                    os.close(current_parent)
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if stamp(info) != originals[path]:
                    raise Conflict()
                new_info = os.stat(new, dir_fd=fd, follow_symlinks=False)
                os.replace(new, name, src_dir_fd=fd, dst_dir_fd=fd)
                applied.append((name, fd, old, after, new_info))
        except BaseException:
            failed = False
            for name, fd, old, after, expected in reversed(applied):
                try:
                    current = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    if (not os.path.samestat(expected, current)
                            or regular(name, fd, current) != after):
                        raise Conflict()
                    os.replace(old, name, src_dir_fd=fd, dst_dir_fd=fd)
                except (OSError, Conflict):
                    failed = True
            if failed:
                raise RollbackFailed()
            raise


def run(request):
    root = 3
    directory = request['directory']
    base = request['base']
    changes = {edit['path']: (edit['before'].encode(), edit['after'].encode())
               for edit in request['changes']}
    skip = SKIP | set(request['exclude'])
    paths = list(changes)
    try:
        verify_root(root, base)
        if request['op'] == 'stage':
            revision, content, _ = walk(root, changes, skip, directory)
            return dict(status='staged', revision=[revision, content])
        with contextlib.ExitStack() as stack:
            fcntl.flock(root, fcntl.LOCK_EX | fcntl.LOCK_NB)
            stack.callback(fcntl.flock, root, fcntl.LOCK_UN)
            verify_root(root, base)
            staged = os.open(directory, DIR)
            stack.callback(os.close, staged)
            _, staged_content, _ = walk(staged, {}, skip)
            revision, content, originals = walk(root, changes, skip)
            if [revision, content] != request['revision']:
                raise Conflict()
            if staged_content != content:
                return dict(status='rejected', reason='staged-checkout-changed', paths=paths)
            publish(root, base, changes, originals)
            return dict(status='applied', paths=paths)
    except Conflict:
        return dict(status='conflict', reason='source-changed-or-unavailable', paths=paths)
    except Limit:
        return dict(status='rejected', reason='snapshot-limit', paths=paths)
    except RollbackFailed:
        return dict(status='rollback-failed', reason='concurrent-write-or-io', paths=paths)
    except BlockingIOError:
        return dict(status='conflict', reason='application-in-progress', paths=paths)
    except (OSError, UnicodeError):
        return dict(status='rejected', reason='filesystem-error', paths=paths)


if __name__ == '__main__':
    print(json.dumps(run(json.load(sys.stdin)), ensure_ascii=True))
