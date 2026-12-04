import os
import re
import resource
import sys

BLOCKED_EVENTS = frozenset({
    'socket.__new__', 'socket.bind', 'socket.connect', 'socket.getaddrinfo', 'socket.gethostbyname',
    'socket.gethostbyaddr', 'socket.sendto', 'socket.sendmsg', 'socket.socketpair',
    'urllib.Request', 'http.client.connect', 'ftplib.connect', 'smtplib.connect',
    'subprocess.Popen', 'os.system', 'os.exec', 'os.posix_spawn', 'os.spawn', 'os.fork', 'os.forkpty',
    'pty.spawn', 'os.kill', 'os.killpg', 'signal.pthread_kill', 'os.chroot',
    'ctypes.dlopen', 'ctypes.dlsym', 'ctypes.dlsym/handle', 'ctypes.call_function',
    'ctypes.cdata', 'ctypes.addressof', 'ctypes.string_at', 'ctypes.wstring_at',
})
PATH_EVENTS = frozenset({
    'open', 'os.listdir', 'os.scandir', 'os.chdir', 'os.chmod', 'os.chown', 'os.remove', 'os.rename',
    'os.rmdir', 'os.mkdir', 'os.symlink', 'os.link', 'os.truncate', 'os.utime',
    'shutil.rmtree', 'shutil.copyfile', 'shutil.move',
})
PLOTS_RE = re.compile(r'matplotlib|\bplt\b|\.plot\b|\.hist\(|\.boxplot\(')


def _limit(which, value):
    resource.setrlimit(which, (value, value))


def apply_limits(mem_bytes, cpu_seconds, file_bytes, nproc=0, nofile=256):
    _limit(resource.RLIMIT_AS, mem_bytes)
    _limit(resource.RLIMIT_CPU, cpu_seconds)
    _limit(resource.RLIMIT_FSIZE, file_bytes)
    _limit(resource.RLIMIT_CORE, 0)
    _limit(resource.RLIMIT_NOFILE, nofile)
    if nproc > 0:
        _limit(resource.RLIMIT_NPROC, nproc)


def first_to_go():
    try:
        with open('/proc/self/oom_score_adj', 'w') as f:
            f.write('1000')
    except OSError:
        pass


def _path_of(args):
    if not args:
        return None
    p = args[0]
    if isinstance(p, bytes):
        p = os.fsdecode(p)
    return p if isinstance(p, str) else None


def _inside(real, base):
    return real == base or real.startswith(base + os.sep)


def make_hook(job_dir, jobs_root):
    job = os.path.realpath(job_dir)
    root = os.path.realpath(jobs_root)
    own_proc = f'/proc/{os.getpid()}'

    def hook(event, args):
        if event in BLOCKED_EVENTS:
            raise PermissionError(f'not allowed in the sandbox: {event}')
        if event in PATH_EVENTS:
            p = _path_of(args)
            if p is None:
                return
            real = os.path.realpath(os.path.join(job, p))
            if _inside(real, root) and not _inside(real, job):
                raise PermissionError('not allowed in the sandbox: files of another job')
            if _inside(real, '/proc') and not _inside(real, own_proc):
                raise PermissionError('not allowed in the sandbox: /proc')
    return hook


def autosave_figures(out_dir):
    plt = sys.modules.get('matplotlib.pyplot')
    if plt is None:
        return
    taken = set(os.listdir(out_dir))
    for num in plt.get_fignums():
        fig = plt.figure(num)
        if getattr(fig, '_qm_saved', False):
            continue
        n = 1
        while f'chart_{num}_{n}.png' in taken:
            n += 1
        name = f'chart_{num}_{n}.png'
        fig.savefig(os.path.join(out_dir, name), dpi=120, bbox_inches='tight')
        taken.add(name)
    plt.close('all')


def track_saves(out_dir):
    try:
        import matplotlib.pyplot as plt
        from matplotlib.figure import Figure
    except Exception:
        return
    original = Figure.savefig

    def savefig(self, *a, **k):
        self._qm_saved = True
        return original(self, *a, **k)

    Figure.savefig = savefig
    plt.show = lambda *a, **k: autosave_figures(out_dir)


def main():
    code_file, mem_bytes, cpu_seconds, file_bytes, jobs_root, nproc, nofile, hook = sys.argv[1:9]
    first_to_go()
    apply_limits(int(mem_bytes), int(cpu_seconds), int(file_bytes), int(nproc), int(nofile))
    job_dir = os.getcwd()
    with open(code_file, 'r', encoding='utf-8') as f:
        source = f.read()
    os.remove(code_file)
    import ctypes
    if PLOTS_RE.search(source):
        track_saves(job_dir)
    if hook == '1':
        sys.addaudithook(make_hook(job_dir, jobs_root))
    scope = {'__name__': '__main__', '__builtins__': __builtins__}
    status = 0
    try:
        exec(compile(source, 'analysis.py', 'exec'), scope)
    except SystemExit as e:
        status = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    except BaseException:
        import traceback
        traceback.print_exc()
        status = 1
    try:
        autosave_figures(job_dir)
    except Exception as e:
        print(f'could not save an open chart: {e}', file=sys.stderr)
    sys.stdout.flush()
    sys.stderr.flush()
    del ctypes
    os._exit(status)


if __name__ == '__main__':
    main()
