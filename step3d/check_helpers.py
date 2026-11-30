"""Checks that every helper program the job tracker uses is installed and works. Run by the installers; run it yourself any time:  python step3d/check_helpers.py
Exit code 0 = everything the quoting / 3D PDF tools need is present."""
import sys, shutil, subprocess, importlib
ok = True
MISSING = []
QUIET = '--missing' in sys.argv   # --missing: print only the pip names that are not installed yet (the installer uses this), nothing else
def line(good, name, note=''):
    global ok
    if not good: ok = False
    if QUIET: return
    print(('  OK       ' if good else '  MISSING  ') + name + ((' - ' + note) if note else ''))
v = sys.version_info
line((3, 10) <= v[:2] <= (3, 12), 'Python %d.%d.%d' % v[:3], '' if (3, 10) <= v[:2] <= (3, 12) else 'needs 3.10, 3.11 or 3.12 (cadquery-ocp has no wheel for this version)')
for mod, pipname in [('OCP', 'cadquery-ocp'), ('numpy', 'numpy'), ('pymeshlab', 'pymeshlab'), ('reportlab', 'reportlab'), ('pypdf', 'pypdf'), ('pdfplumber', 'pdfplumber'), ('PIL', 'pillow')]:
    try:
        m = importlib.import_module(mod); line(True, pipname, getattr(m, '__version__', ''))
    except Exception as e:
        MISSING.append(pipname)
        line(False, pipname, 'pip install ' + pipname + '   (' + str(e).split('\n')[0][:80] + ')')
ff = shutil.which('ffmpeg')
if ff:
    try: ver = subprocess.run([ff, '-version'], capture_output=True, text=True, timeout=10).stdout.split('\n')[0]
    except Exception: ver = ff
    line(True, 'ffmpeg (shrinks uploaded videos)', ver[:60])
elif not QUIET:
    print('  optional ffmpeg (shrinks uploaded videos): not found; the tracker works without it, videos are just stored at full size')
nd = shutil.which('node')
line(bool(nd), 'Node.js (runs the server)', '' if nd else 'install Node 22.13 or newer from nodejs.org (needed for part history)')
if QUIET:
    print(' '.join(MISSING))
sys.exit(0 if ok else 1)
