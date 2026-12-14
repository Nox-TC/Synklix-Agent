"""Read one tree under the directory descriptor provided by the caller."""
import json
import os
import stat
import sys
from contextlib import contextmanager


def emit(kind, path, *args):
    # A header is followed by exactly the declared number of raw bytes for files.
    sys.stdout.buffer.write((json.dumps([kind, path, *args], ensure_ascii=False) + '\n').encode())


class Stop(Exception):
    pass


@contextmanager
def opened(parent, name, expected, directory=False):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    if directory:
        flags |= os.O_DIRECTORY
    fd = os.open(name, flags, dir_fd=parent)
    try:
        # Metadata from enumeration is only a hint. Check the object we opened.
        actual = os.fstat(fd)
        if not os.path.samestat(expected, actual) or actual.st_mode != expected.st_mode:
            raise OSError()
        yield fd, actual
    finally:
        os.close(fd)


def snapshot(root, config):
    strict = config['strict']
    ignored = set(config['ignored'])
    extensions = set(config['extensions'])
    manifests = set(config['manifests'])
    entries = files = total = metadata = metadata_bytes = 0

    def error(path, code, message):
        emit(code, path, message)
        if strict:
            raise Stop()

    def directory(fd, prefix, depth):
        nonlocal entries
        names = []
        with os.scandir(fd) as listing:
            for entry in listing:
                entries += 1
                if entries > config['maxEntries']:
                    error(prefix, 'LIMIT', 'Directory traversal limit exceeded')
                    raise Stop()
                if not entry.name.startswith('.') and entry.name not in ignored:
                    names.append(entry.name)
        # Match JavaScript's UTF-16 sort order.
        names.sort(key=lambda name: name.encode('utf-16-be', 'surrogatepass'))
        for name in names:
            path = prefix + '/' + name if prefix else name
            if depth >= config['maxDepth']:
                error(path, 'LIMIT', 'Directory traversal limit exceeded')
                raise Stop()
            try:
                name.encode('utf-8')
                visit(fd, name, path, depth + 1)
            except UnicodeError:
                error(prefix, 'SOURCE', 'Invalid UTF-8 name or source')
            except OSError:
                error(path, 'IO', 'Cannot read entry or entry changed')

    def visit(parent, name, path, depth):
        nonlocal files, total, metadata, metadata_bytes
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if stat.S_ISLNK(info.st_mode):
            return error(path, 'SYMLINK', 'Symbolic link skipped')
        if stat.S_ISDIR(info.st_mode):
            with opened(parent, name, info, True) as (fd, _):
                if strict:
                    emit('directory', path)
                return directory(fd, path, depth)

        manifest = name in manifests
        ext = os.path.splitext(name)[1]
        if not manifest and (ext if strict else ext.lower()) not in extensions:
            if strict:
                emit('other', path)
            return
        if not stat.S_ISREG(info.st_mode):
            if strict:
                error(path, 'SOURCE', 'Expected a regular source file')
            return
        if manifest:
            if metadata >= 1024 or info.st_size > 262144 or metadata_bytes + info.st_size > 4194304:
                return error(path, 'LIMIT', 'Package metadata exceeds limits')
        elif files >= config['maxFiles'] or total >= config['maxBytes']:
            error(path, 'LIMIT', 'Project file or byte limit reached')
            raise Stop()
        elif info.st_size > config['maxFileBytes'] or total + info.st_size > config['maxBytes']:
            return error(path, 'LIMIT', 'Source exceeds byte limit')

        with opened(parent, name, info) as (fd, actual):
            if actual.st_size != info.st_size:
                raise OSError()
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                data = stream.read(actual.st_size + 1)
            after = os.fstat(fd)
            if len(data) != actual.st_size or after.st_mtime_ns != actual.st_mtime_ns:
                raise OSError()
        try:
            data.decode('utf-8')
        except UnicodeError:
            return error(path, 'SOURCE', 'Cannot read UTF-8 source')
        if manifest:
            metadata += 1
            metadata_bytes += len(data)
        else:
            files += 1
            total += len(data)
        emit('manifest' if manifest else 'file', path, len(data), bool(actual.st_mode & 0o111))
        sys.stdout.buffer.write(data)

    try:
        directory(root, '', 0)
    except Stop:
        pass


if __name__ == '__main__':
    snapshot(3, json.load(sys.stdin))
