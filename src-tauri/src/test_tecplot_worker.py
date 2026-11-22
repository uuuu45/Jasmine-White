import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

import tecplot_worker as worker


class InstantColorRangesTest(unittest.TestCase):
    def render(self, settings, frame_count, shared=None):
        observed = []

        def native(_exe, stage, commands, _timeout):
            for line in commands:
                if line.startswith('$!GLOBALCONTOUR 1 COLORMAPFILTER'):
                    observed.append(line)
                if line.startswith('$!SAVELAYOUT "|ROOT|/'):
                    (stage / line.split('|ROOT|/')[1].rstrip('"')).write_bytes(b'#!PK')

        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'run_native', native):
            root = Path(tmp)
            exe = root / 'tec360.exe'
            exe.touch()
            sources = []
            for index in range(frame_count):
                source = root / f'PIVlab_{index + 1:04}.dat'
                # The reproducible 5% sample from 21 frames is at indices 12 and 13.
                omega = {12: -.28, 13: .32}.get(index, .8)
                frame = worker.Frame(('x', 'y', 'u', 'v', 'isNaN', 'magnitude', 'vorticity'), (2, 2),
                                     np.array([[0, 0, 1, 0, 0, 1, omega], [1, 0, 1, 0, 0, 1, omega],
                                               [0, 1, 1, 0, 0, 1, omega], [1, 1, 0, 0, 1, 0, 99]]))
                frame.write(source, 'pixel')
                sources.append(str(source))
            request = {
                'exe': str(exe), 'sources': sources, 'output': str(root / 'export'), 'sharedRanges': shared,
                'settings': {'mode': 'instant_four', 'units': 'pixel', 'products': ['vorticity'],
                             'normalPng': False, 'highPng': False, 'saveLpk': True, 'parallelWorkers': 1,
                             **settings},
            }
            log = io.StringIO()
            with contextlib.redirect_stdout(log):
                result = worker.execute(request)
        self.assertEqual(result['files'], frame_count)
        return observed, [json.loads(line) for line in log.getvalue().splitlines()]

    def test_uses_one_scale_from_sampled_instantaneous_values(self):
        commands, log = self.render({'instantRangeMode': 'auto_robust'}, 21)
        sample = [event for event in log if event['phase'] == 'sample']
        self.assertEqual((sample[0]['completed'], sample[0]['total']), (0, 2))
        self.assertIn('2/21', sample[0]['message'])
        self.assertEqual(sample[-1]['ranges'], {'vorticity': [-.4, .4]})
        self.assertEqual(len(commands), 22)
        self.assertTrue(all('CMIN=-0.4 CMAX=0.4' in command for command in commands))

    def test_shared_range_remains_fixed(self):
        commands, log = self.render({'instantRangeMode': 'auto_robust', 'scaleMode': 'shared'}, 1,
                                    {'vorticity': [-.25, .25]})
        self.assertFalse(any(event['phase'] == 'sample' for event in log))
        self.assertTrue(all('CMIN=-0.25 CMAX=0.25' in command for command in commands))


if __name__ == '__main__':
    unittest.main()
