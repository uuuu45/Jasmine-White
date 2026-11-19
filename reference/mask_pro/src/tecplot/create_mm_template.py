"""Create a separate mm template from the supplied legacy Speed/px LPK."""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile
import numpy as np


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--template', type=Path, required=True)
    parser.add_argument('--sample', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--exe', type=Path, required=True)
    parser.add_argument('--speed-max', type=float, default=600)
    args = parser.parse_args()
    if args.output.exists():
        raise ValueError('Output already exists; choose a new template filename')
    data = np.loadtxt(args.sample, skiprows=6)
    stage = Path(tempfile.mkdtemp(prefix='tecplot_template_'))
    shutil.copy2(args.template, stage/'original.lpk')
    shutil.copy2(args.sample, stage/'sample.dat')
    commands = ['#!MC 1410', "$!VARSET |ROOT| = '|MACROFILEPATH|'",
        '$!OPENLAYOUT "|ROOT|/original.lpk"',
        '# Reassign the missing legacy Speed variable BEFORE replacing the data.',
        '$!GLOBALCONTOUR 1 VAR = 7',
        '$!COMPATIBILITY USENAMESFORVARIABLEASSIGNMENTS = TRUE',
        '$!READDATASET \'"|ROOT|/sample.dat"\'',
        '  READDATAOPTION = REPLACE', '  RESETSTYLE = NO',
        '$!GLOBALCONTOUR 1 VAR = 7',
        '$!GLOBALCONTOUR 1 COLORMAPFILTER {COLORMAPDISTRIBUTION = CONTINUOUS}',
        '$!GLOBALCONTOUR 1 COLORMAPFILTER {CONTINUOUSCOLOR {CMIN = 0 CMAX = %g}}' % args.speed_max,
        '$!GLOBALCONTOUR 1 COLORCUTOFF {INCLUDEMIN = NO INCLUDEMAX = NO}',
        '$!CONTOURLEVELS NEW', '  CONTOURGROUP = 1', '  RAWDATA', '13']
    commands += [str(x) for x in np.linspace(0, args.speed_max, 13)]
    commands += [
        '$!TWODAXIS XDETAIL {VARNUM=1}', '$!TWODAXIS YDETAIL {VARNUM=2}',
        '$!TWODAXIS XDETAIL {TITLE {TITLEMODE=USETEXT TEXT="x (mm)"}}',
        '$!TWODAXIS YDETAIL {TITLE {TITLEMODE=USETEXT TEXT="y (mm)"}}',
        '$!TWODAXIS XDETAIL {RANGEMIN=%.17g RANGEMAX=%.17g GRSPACING=20}' % (data[:,0].min(),data[:,0].max()),
        '$!TWODAXIS YDETAIL {RANGEMIN=%.17g RANGEMAX=%.17g GRSPACING=20 ISREVERSED=YES}' % (data[:,1].min(),data[:,1].max()),
        '$!BLANKING VALUE {INCLUDE=YES CONSTRAINT 1 {INCLUDE=YES VARA=5 RELOP=GREATERTHAN VALUECUTOFF=0.5}}',
        '$!FIELDLAYERS SHOWCONTOUR=YES', '$!FIELDLAYERS SHOWSHADE=NO',
        '$!ATTACHTEXT', '  ANCHORPOS {X=12 Y=96}', '  TEXT="Speed (mm/s)"',
        '$!REDRAWALL', '$!SAVELAYOUT "|ROOT|/repaired.lpk"', '  INCLUDEDATA=YES',
        '$!EXPORTSETUP EXPORTFORMAT=PNG', '$!EXPORTSETUP IMAGEWIDTH=1600',
        '$!EXPORTSETUP EXPORTFNAME="|ROOT|/preview.png"', '$!EXPORT EXPORTREGION=CURRENTFRAME', '$!QUIT']
    macro = stage/'repair.mcr'; macro.write_text('\n'.join(commands)+'\n', encoding='ascii')
    startup = subprocess.STARTUPINFO();startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW;startup.wShowWindow=0
    with (stage/'native.log').open('w') as log:
        result = subprocess.run([str(args.exe), '-b', '-p', str(macro)], cwd=stage, stdout=log,
                                stderr=subprocess.STDOUT, timeout=180, startupinfo=startup)
    print('Stage:', stage, flush=True)
    if result.returncode or not (stage/'repaired.lpk').is_file():
        raise RuntimeError('Template creation failed; inspect '+str(stage))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(stage/'repaired.lpk', args.output)
    shutil.copy2(stage/'preview.png', args.output.with_suffix('.preview.png'))
    shutil.copy2(macro, args.output.with_suffix('.mcr'))
    print('Created:',args.output)


if __name__ == '__main__':
    main()
