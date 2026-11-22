import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

import tecplot_worker as worker


class InstantColorRangesTest(unittest.TestCase):
    def render(self, settings, frame_count, shared=None, names=None):
        observed = []

        def native(_exe, stage, commands, _timeout):
            width = 0
            for line in commands:
                if line.startswith('$!GLOBALCONTOUR 1 COLORMAPFILTER'):
                    observed.append(line)
                if line.startswith('$!SAVELAYOUT "|ROOT|/'):
                    (stage / line.split('|ROOT|/')[1].rstrip('"')).write_bytes(b'#!PK')
                if line.startswith('$!EXPORTSETUP IMAGEWIDTH='):
                    width = int(line.split('=')[1])
                if line.startswith('$!EXPORTSETUP EXPORTFNAME="|ROOT|/'):
                    Image.new('RGB', (width, width)).save(stage / line.split('|ROOT|/')[1].rstrip('"'))

        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'run_native', native):
            root = Path(tmp)
            exe = root / 'tec360.exe'
            exe.touch()
            sources = []
            for index in range(frame_count):
                source = root / (names[index] if names else f'PIVlab_{index + 1:04}.dat')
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
            output = root / 'export'
            files = {path.relative_to(output).as_posix() for path in output.rglob('*') if path.is_file()}
            index_file = output / 'frame_index.json'
            index = json.loads(index_file.read_text(encoding='utf-8')) if index_file.is_file() else None
        return observed, [json.loads(line) for line in log.getvalue().splitlines()], result['files'], files, index

    def test_uses_one_scale_from_sampled_instantaneous_values(self):
        commands, log, count, _, _ = self.render({'instantRangeMode': 'auto_robust'}, 21)
        self.assertEqual(count, 21)
        sample = [event for event in log if event['phase'] == 'sample']
        self.assertEqual((sample[0]['completed'], sample[0]['total']), (0, 2))
        self.assertIn('2/21', sample[0]['message'])
        self.assertEqual(sample[-1]['ranges'], {'vorticity': [-.4, .4]})
        self.assertEqual(len(commands), 22)
        self.assertTrue(all('CMIN=-0.4 CMAX=0.4' in command for command in commands))

    def test_shared_range_remains_fixed(self):
        commands, log, count, _, _ = self.render({'instantRangeMode': 'auto_robust', 'scaleMode': 'shared'}, 1,
                                                  {'vorticity': [-.25, .25]})
        self.assertEqual(count, 1)
        self.assertFalse(any(event['phase'] == 'sample' for event in log))
        self.assertTrue(all('CMIN=-0.25 CMAX=0.25' in command for command in commands))

    def test_numbered_outputs_and_utf8_index_across_chunks(self):
        names = ['相机 01.dat', '试验结果_02.dat', 'CON 数据.dat']
        _, _, count, files, index = self.render({'normalPng': True, 'width': 640, 'chunkSize': 1,
                                                'parallelWorkers': 2}, 3, names=names)
        self.assertEqual(count, 6)
        self.assertEqual(files, {'frame_index.json', 'template/vorticity_pixel.lpk'} | {
            f'04_vorticity/{folder}/frame_{i:05d}.{ext}'
            for i in range(1, 4) for folder, ext in [('lpk', 'lpk'), ('png_640px', 'png')]
        })
        self.assertEqual(index, [{'frame': f'frame_{i:05d}', 'source': name}
                                 for i, name in enumerate(names, 1)])

    def test_mean_outputs_keep_fixed_names(self):
        _, _, count, files, _ = self.render({'mode': 'mean_four', 'normalPng': True, 'width': 640,
                                            'figureLayout': 'both'}, 2, names=['样本 01.dat', '样本 02.dat'])
        self.assertEqual(count, 9)
        self.assertIn('00_combined/png_640px/mean_four.png', files)
        self.assertIn('04_vorticity/lpk/mean_vorticity.lpk', files)
        self.assertTrue(all(path.isascii() for path in files), files)


class VorticityPostprocessingTest(unittest.TestCase):
    def frame(self, size=9):
        y, x = np.mgrid[:size, :size] * 8.
        u = 2 * y
        v = x * 0
        mask = x * 0
        mask[4, 2] = 1
        return worker.Frame(('x', 'y', 'u', 'v', 'isNaN', 'magnitude', 'vorticity'),
                            x.shape, np.column_stack([a.ravel() for a in (x, y, u, v, mask, u, v)]))

    def test_wide_derivative_preserves_velocity_and_masks_crossings(self):
        frame = self.frame()
        old_u = frame.column('u').copy()
        worker.recompute_vorticity(frame, None, 2)
        np.testing.assert_array_equal(frame.column('u'), old_u)
        omega = frame.column('vorticity').reshape(frame.shape)
        self.assertEqual(omega[4, 5], 2)
        self.assertTrue(np.isnan(omega[4, 4]))
        self.assertTrue(np.isnan(omega[0, 4]))
        self.assertTrue(frame.valid.reshape(frame.shape)[4, 4])

    def test_smoothing_is_independent_and_preserves_constant_velocity(self):
        frame = self.frame()
        frame.column('u')[:] = 3
        worker.recompute_vorticity(frame, .2, 1)
        omega = frame.column('vorticity').reshape(frame.shape)
        np.testing.assert_allclose(omega[np.isfinite(omega)], 0, atol=1e-12)
        self.assertTrue(np.isnan(omega[4, 2]))
        self.assertGreater(np.isfinite(omega).sum(), 0)


if __name__ == '__main__':
    unittest.main()
