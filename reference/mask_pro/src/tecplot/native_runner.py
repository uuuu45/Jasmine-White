"""Interruptible native rendering with provisional per-frame progress."""
import subprocess
import time
import os


class EmergencyStop(Exception):
    pass


class RenderStalled(subprocess.TimeoutExpired):
    def __init__(self,command,timeout,completed):
        super().__init__(command,timeout)
        self.completed=completed


def render_native(command, stage, timeout, urgent, progress):
    startup=None
    if os.name=='nt':
        startup=subprocess.STARTUPINFO();startup.dwFlags|=subprocess.STARTF_USESHOWWINDOW;startup.wShowWindow=0
    started=time.monotonic();last=0;reported=0;last_progress=started;completed=0
    with (stage/'tecplot.log').open('w',encoding='utf-8') as log:
        process=subprocess.Popen(command,cwd=stage,stdout=log,stderr=subprocess.STDOUT,startupinfo=startup)
        try:
            while True:
                if urgent():raise EmergencyStop()
                elapsed=time.monotonic()-started
                code=process.poll()
                if code is not None:return code
                if elapsed-last>=1:
                    # Files remain provisional until the batch checkpoint commits.
                    count=0
                    for p in stage.glob('frame_*.png'):
                        try:
                            with p.open('rb') as image:
                                image.seek(-8,2)
                                count+=image.read(8)==b'IEND\xaeB`\x82'
                        except (OSError,ValueError):pass
                    if count>completed:
                        completed=count;last_progress=time.monotonic()
                    milestone=(count//10)*10
                    if milestone>reported:
                        progress(milestone,elapsed);reported=milestone
                    last=elapsed
                # Large images may take longer than the old whole-batch limit.
                # Timeout only when no *complete* new PNG appears for this long.
                if time.monotonic()-last_progress>timeout:raise RenderStalled(command,timeout,completed)
                time.sleep(.1)
        finally:
            if process.poll() is None:
                process.kill();process.wait()
