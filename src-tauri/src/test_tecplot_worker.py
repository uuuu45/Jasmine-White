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
    def test_interactive_color_sampling_can_be_bounded_without_changing_export(self):
        self.assertEqual(len(worker.sample_positions(3999, 10)), 10)
        self.assertEqual(len(worker.sample_positions(3999)), 200)
        self.assertEqual(worker.sample_positions(20, 10), worker.sample_positions(20))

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


class SpeedWorkflowTest(unittest.TestCase):
    def render(self, settings=None, preview=None, blocked=False, points=None, native_available=True, descending=False,
               saved_grid=None, automatic=False):
        macros = []

        def native(_exe, stage, commands, _timeout):
            macros.append(commands)
            width = 0
            for command in commands:
                if command.startswith('$!SAVELAYOUT "|ROOT|/'):
                    (stage / command.split('|ROOT|/')[1].rstrip('"')).write_bytes(b'#!PK')
                if command.startswith('$!EXPORTSETUP IMAGEWIDTH='):
                    width = int(command.split('=')[1])
                if command.startswith('$!EXPORTSETUP EXPORTFNAME="|ROOT|/'):
                    Image.new('RGB', (width, width)).save(stage / command.split('|ROOT|/')[1].rstrip('"'))

        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'run_native', native):
            root = Path(tmp)
            exe = root / 'tec360.exe'
            if native_available:
                exe.touch()
            sources = [root / f'输入_{i}.dat' for i in (1, 2)]
            coordinates = range(3, -1, -1) if descending else range(4)
            for i, source in enumerate(sources):
                header = ('# x [px] y [px] u [px/frame] v [px/frame]\n'
                          'VARIABLES = "x", "y", "u", "v", "isNaN"\n'
                          'ZONE I=4, J=4, K=1, F=POINT\n')
                rows = [f'{x} {y} 3 4 {int(blocked and i and x == y == 0)}\n'
                        for y in coordinates for x in coordinates]
                source.write_text(header + ''.join(rows), encoding='ascii')
            request = {
                'speedWorkflow': True, 'exe': str(exe) if native_available else None,
                'sources': [str(path) for path in sources],
                'output': str(root / 'export'),
                'settings': {'units': 'pixel', 'mode': 'mean_four', 'products': ['vorticity'],
                             'width': 640, 'chunkSize': 1, 'parallelWorkers': 1, **(settings or {})},
            }
            with contextlib.redirect_stdout(io.StringIO()):
                if preview is not None:
                    result = worker.execute({**request, 'preview': preview})
                elif automatic:
                    result = worker.execute(request)
                else:
                    prepared = worker.execute({**request, 'preview': {'frame': 1, 'points': [], 'direction': 'both'}})
                    request['settings']['streamlineSeeds'] = {'units': 'pixel', 'grid': saved_grid or prepared['preview']['grid'],
                                                              'direction': 'both',
                                                              'points': points or [[0.5, 0.5], [2.5, 2.5]]}
                    macros.clear()
                    request['output'] = str(root / 'batch')
                    result = worker.execute(request)
            last_coordinate = 0 if descending else 3
            self.assertEqual(sources[0].read_text(encoding='ascii').splitlines()[-1],
                             f'{last_coordinate} {last_coordinate} 3 4 0')
            output = Path(result['path'])
            files = {path.relative_to(output).as_posix() for path in output.rglob('*') if path.is_file()}
            if 'seed_mesh.png' in files:
                with Image.open(output / 'seed_mesh.png') as image:
                    self.assertEqual(image.format, 'PNG')
                    image.verify()
            index = output / 'frame_index.json'
            return result, files, macros, json.loads(index.read_text(encoding='utf-8')) if index.is_file() else None

    def test_automatic_batch_renders_without_saved_points_and_exports_seed_mesh(self):
        _, files, macros, index = self.render(automatic=True, blocked=True)
        self.assertIn('seed_mesh.dat', files)
        self.assertIn('streamline_seeds.json', files)
        self.assertTrue(any(command.startswith('$!STREAMTRACE ADD') for command in macros[0]))
        self.assertTrue(all(frame['validSeedCount'] > 0 for frame in index))
        self.assertNotIn('seed_mesh.png', files)

    def test_seed_mesh_png_is_an_optional_automatic_batch_output(self):
        _, files, _, _ = self.render(settings={'seedMeshPng': True}, automatic=True)
        self.assertIn('seed_mesh.png', files)
        _, manual_files, _, _ = self.render(settings={'seedMeshPng': True})
        self.assertNotIn('seed_mesh.png', manual_files)

    def test_automatic_preview_uses_valid_points_outside_the_mask(self):
        result, _, _, _ = self.render(preview={'frame': 2, 'embedded': True, 'autoSeeds': True},
                                       blocked=True, native_available=False)
        points = result['preview']['autoPoints']
        self.assertTrue(points)
        self.assertTrue(all(x > 1 or y > 1 for x, y in points))
        self.assertTrue(result['preview']['autoMesh'])
        self.assertTrue(all(len(edge) == 4 and all(0 <= value <= 3 for value in edge)
                            for edge in result['preview']['autoMesh']))

    def test_boundary_seeds_cover_both_lower_corners_without_detected_vortices(self):
        y, x = np.indices((97, 129), dtype=float)
        valid = (8 <= x) & (x <= 120) & (6 <= y) & (y <= 90)
        values = np.stack((x, y, np.ones_like(x), np.zeros_like(y), ~valid), axis=-1).reshape(-1, 5)
        frame = worker.Frame(worker.SPEED_INPUT, x.shape, values)
        grid = worker.SpeedGrid.from_frame(frame, 'pixel')
        field = worker.SeedField(grid, frame)
        self.assertFalse(field.rotation.any())
        plan = worker.auto_seed_plan(grid, [field])

        lower_left = [(x, y) for x, y in plan.points if x < 30 and y > 72]
        lower_right = [(x, y) for x, y in plan.points if x > 98 and y > 72]
        self.assertGreaterEqual(len(lower_left), 4)
        self.assertGreaterEqual(len(lower_right), 4)
        self.assertTrue(all(8 < x < 120 and 6 < y < 90 for x, y in plan.points))
        self.assertEqual(grid.invalid_seeds(frame, plan.points), [])

    def test_corner_vortex_is_refined_and_late_vortex_can_add_points(self):
        y, x = np.indices((65, 65), dtype=float)
        valid = (x >= 1) & (y <= 63)

        def field(rotation):
            core = ((x - 4)**2 + (y - 59)**2 <= 11) if rotation else np.zeros_like(valid)
            u = np.where(core, -.34 * (y - 59), 1.)
            v = np.where(core, .34 * (x - 4), 0.)
            return worker.Frame(worker.SPEED_INPUT, x.shape, np.stack((x, y, u, v, ~valid), axis=-1).reshape(-1, 5))

        smooth, rotating = field(False), field(True)
        grid = worker.SpeedGrid.from_frame(smooth, 'pixel')
        in_corner = lambda point: (point[0] - 4)**2 + (point[1] - 59)**2 <= 11
        plan = worker.auto_seed_plan(grid, [worker.SeedField(grid, rotating)])
        self.assertTrue(any(in_corner(point) and point not in plan.shared for point in plan.points))
        smooth_plan = worker.auto_seed_plan(grid, [worker.SeedField(grid, smooth)])
        self.assertEqual(plan.shared, smooth_plan.shared)
        additional = smooth_plan.supplement(grid, rotating, smooth_plan.points)
        self.assertTrue(any(in_corner(point) for point in additional))
        self.assertEqual(grid.invalid_seeds(rotating, plan.points + additional), [])

    def test_shared_grid_includes_a_vortex_seen_only_in_the_second_of_ten_samples(self):
        y, x = np.indices((65, 65), dtype=float)
        core = (x - 4)**2 + (y - 59)**2 <= 11
        valid = (x >= 1) & (y <= 63)

        def field(rotates):
            u = np.where(core & rotates, -.34 * (y - 59), 1.)
            v = np.where(core & rotates, .34 * (x - 4), 0.)
            return worker.Frame(worker.SPEED_INPUT, x.shape, np.stack((x, y, u, v, ~valid), axis=-1).reshape(-1, 5))

        smooth, vortex = field(False), field(True)
        reversed_data = vortex.data.reshape(*vortex.shape, -1)[:, ::-1].reshape(-1, 5)
        reversed_vortex = worker.Frame(vortex.names, vortex.shape, reversed_data)
        grid = worker.SpeedGrid.from_frame(smooth, 'pixel')
        reversed_grid = worker.SpeedGrid.from_frame(reversed_vortex, 'pixel')
        with tempfile.TemporaryDirectory() as temporary:
            paths = [Path(temporary) / f'PIVlab_{i + 1:04}.dat' for i in range(10)]
            for index, path in enumerate(paths):
                (reversed_vortex if index == 1 else smooth).write(path, 'pixel')
            plan = worker.prepare_auto_seed_plan(grid, paths, smooth, 0, 'pixel', None)
            second = worker.prepare_auto_seed_plan(reversed_grid, paths, reversed_vortex, 1, 'pixel', None)
            self.assertTrue(plan.features[58, 4])
            self.assertEqual(plan.points, second.points)
            self.assertEqual(worker.seed_mesh_segments(grid, plan), worker.seed_mesh_segments(reversed_grid, second))

    def test_shared_grid_can_seed_a_separate_region_valid_in_one_sample(self):
        y, x = np.indices((65, 65), dtype=float)
        left = x <= 30
        pocket = (x >= 50) & (y >= 50)
        core = (x - 56)**2 + (y - 57)**2 <= 16

        def field(rotates):
            valid = left | (pocket & rotates)
            u = np.where(core & rotates, -.34 * (y - 57), 1.)
            v = np.where(core & rotates, .34 * (x - 56), 0.)
            values = np.stack((x, y, u, v, ~valid), axis=-1).reshape(-1, 5)
            return worker.Frame(worker.SPEED_INPUT, x.shape, values)

        smooth, vortex = field(False), field(True)
        grid = worker.SpeedGrid.from_frame(smooth, 'pixel')
        plan = worker.auto_seed_plan(grid, [worker.SeedField(grid, smooth)] * 9 + [worker.SeedField(grid, vortex)])
        pocket_points = [point for point in plan.points if point[0] > 50 and point[1] > 50]
        self.assertTrue(pocket_points)
        self.assertEqual(grid.invalid_seeds(vortex, pocket_points), [])

    def test_preview_binds_velocity_and_uses_true_magnitude_and_valid_points(self):
        result, files, macros, _ = self.render(preview={'frame': 2, 'points': [[0.5, 0.5], [-1, 1]], 'direction': 'reverse'})
        self.assertEqual(result['preview']['bounds'], [0, 3, 0, 3])
        self.assertEqual(result['preview']['range'], (0, 5))
        self.assertEqual(result['preview']['invalidSeeds'], [1])
        self.assertEqual(result['preview']['source'], '输入_2.dat')
        self.assertEqual(files, {'picker.png', 'preview.png', 'preview.lpk'})
        commands = '\n'.join(macros[-1])
        self.assertLess(commands.index('UVAR=3 VVAR=4'), commands.index('ISREVERSED=YES'))
        self.assertLess(commands.index('ISREVERSED=YES'), commands.index('GLOBALCONTOUR 1 VAR=6'))
        self.assertIn('Diverging - Blue/Red', commands)
        self.assertIn('COLORMAPDISTRIBUTION=BANDED', commands)
        self.assertEqual(commands.count('$!STREAMTRACE ADD'), 1)
        self.assertIn('DIRECTION=REVERSE STARTPOS {X=0.5 Y=0.5}', commands)

    def test_embedded_preview_uses_cached_scale_and_normalizes_grid_without_tecplot(self):
        result, files, macros, _ = self.render(preview={'frame': 2, 'embedded': True, 'range': [0, 8]},
                                               blocked=True, descending=True, native_available=False)
        self.assertEqual(result['preview']['source'], '输入_2.dat')
        self.assertEqual(result['preview']['bounds'], [0, 3, 0, 3])
        self.assertEqual(result['preview']['range'], (0, 8))
        self.assertEqual(result['preview']['invalidSeeds'], [])
        self.assertEqual(files, {'picker.png'})
        self.assertEqual(macros, [])
        self.assertNotIn('template', result)
        field = result['field']
        self.assertEqual(field['x'], [0, 1, 2, 3])
        self.assertEqual(field['y'], [0, 1, 2, 3])
        self.assertEqual(field['u'], [0, *([3] * 15)])
        self.assertEqual(field['v'], [0, *([4] * 15)])
        self.assertEqual(field['valid'], [False, *([True] * 15)])

    def test_native_reference_honors_cached_preview_scale(self):
        preview = {'frame': 2, 'range': [0, 2.5]}
        result, _, macros, _ = self.render(preview=preview)
        embedded, _, _, _ = self.render(preview={**preview, 'embedded': True}, native_available=False)
        self.assertEqual(result['preview']['range'], (0, 2.5))
        start = macros[-1].index('  RAWDATA') + 1
        self.assertEqual(macros[-1][start:start + 12],
                         ['11', '0', '0.25', '0.5', '0.75', '1', '1.25', '1.5', '1.75', '2', '2.25', '2.5'])
        self.assertEqual(embedded['preview']['levels'], [i / 4 for i in range(11)])
        self.assertEqual(len(embedded['preview']['palette']), 12)

    def test_manual_speed_bounds_are_preserved_around_round_levels(self):
        result, _, _, _ = self.render(preview={'frame': 2, 'range': [0.13, 1.17], 'embedded': True})
        self.assertEqual(result['preview']['levels'], [0.13, *[i / 10 for i in range(2, 12)], 1.17])

    def test_experiment_points_use_the_receiving_case_grid_without_moving_coordinates(self):
        result, _, macros, _ = self.render(settings={'usesExperimentStreamlineSeeds': True}, saved_grid='another-grid')
        self.assertEqual(result['files'], 2)
        self.assertIn('$!STREAMTRACE ADD STREAMTYPE=TWODLINE DIRECTION=BOTH STARTPOS {X=0.5 Y=0.5}', macros[-1])
        with self.assertRaisesRegex(ValueError, '网格、单位或校准已变更'):
            self.render(saved_grid='another-grid')

    def test_speed_only_skips_masked_seed_without_renumbering_frames(self):
        result, files, macros, index = self.render(blocked=True)
        self.assertEqual(files, {'template/speed_pixel.lpk', 'frame_index.json',
                                 '01_speed_streamlines/png_640px/frame_00001.png',
                                 '01_speed_streamlines/png_640px/frame_00002.png'})
        self.assertEqual(result['files'], 2)
        self.assertEqual([frame['source'] for frame in index], ['输入_1.dat', '输入_2.dat'])
        self.assertEqual(index[1]['skippedSeeds'], [0])
        self.assertEqual(sum(cmd.startswith('$!STREAMTRACE ADD') for cmd in macros[-1]), 1)

    def test_frame_without_valid_seeds_keeps_its_cloud_and_zone(self):
        result, files, macros, index = self.render(settings={'nativeZones': True}, blocked=True, points=[[0.5, 0.5]])
        self.assertEqual(result['files'], 4)
        self.assertIn('01_speed_streamlines/png_640px/frame_00002.png', files)
        self.assertIn('native_zones/speed_zones.lpk', files)
        self.assertIn('native_zones/export_speed_zones.mcr', files)
        self.assertEqual([frame.get('skippedSeeds') for frame in index], [None, [0]])
        self.assertIn('$!STREAMTRACELAYERS SHOW=NO', macros[-2])

    def test_native_zone_package_includes_frame_specific_export_macro_when_seeds_change(self):
        result, files, _, _ = self.render(settings={'nativeZones': True}, blocked=True)
        self.assertIn('native_zones/speed_zones.lpk', files)
        self.assertIn('native_zones/export_speed_zones.mcr', files)
        self.assertEqual(result['files'], 4)


class CompactDatTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def source(self, name='a.dat', scale=1, hole=False, extended=False, units='pixel'):
        y, x = np.mgrid[:7, :7].astype(float)
        mask = np.zeros_like(x)
        u, v = scale * 3 * y, scale * x
        if hole:
            mask[3, 2] = 1
            u[3, 2] = v[3, 2] = 0
        names = worker.SPEED_INPUT
        fields = [x, y, u, v, mask]
        if extended:
            names += ('vorticity', 'magnitude', 'divergence', 'Q_criterion', 'shear_rate',
                      'simple_strain', 'vector_direction', 'correlation_map', 'uncertainty_map')
            fields.extend(np.full_like(x, i) for i in range(10, 19))
        path = self.root / name
        worker.Frame(names, x.shape, np.column_stack([a.ravel() for a in fields])).write(path, units)
        return path

    def test_pixel_speed_and_image_coordinate_sign(self):
        path = self.source(hole=True)
        original = path.read_bytes()
        frame = worker.read_frame(path, 'pixel', None)
        self.assertAlmostEqual(frame.column('magnitude')[24], np.hypot(9, 3))
        self.assertTrue(np.isnan(frame.column('magnitude')[23]))
        self.assertEqual(frame.column('vorticity')[25], 2)
        self.assertTrue(frame.valid[24])
        for index in (0, 16, 22, 23, 24, 30):
            self.assertTrue(np.isnan(frame.column('vorticity')[index]))
            self.assertEqual(frame.column(worker.VORTICITY_MASK)[index], 1)
        self.assertEqual(worker.read_frame(path, 'pixel', None, speed_only=True).names, worker.SPEED_INPUT)
        self.assertEqual(path.read_bytes(), original)

    def test_nonfinite_velocities_do_not_contaminate_neighbors(self):
        path = self.source()
        path.write_text(path.read_text().replace('2 3 9 2 0', '2 3 inf 2 0'))
        frame = worker.read_frame(path, 'pixel', None)
        self.assertFalse(frame.valid[23])
        self.assertTrue(np.isnan(frame.column('magnitude')[23]))
        self.assertEqual(frame.column(worker.VORTICITY_MASK)[24], 1)
        self.assertEqual(frame.column('vorticity')[25], 2)

    def test_calibrate_before_differentiating(self):
        path = self.source()
        frame = worker.read_frame(path, 'physical', (.25, .02))
        self.assertAlmostEqual(frame.column('magnitude')[24], np.hypot(9, 3) * 12.5)
        self.assertAlmostEqual(frame.column('vorticity')[24], 100)
        self.assertEqual(frame.velocity_scale, 12.5)

    def test_physical_sources(self):
        path = self.source(units='physical')
        mm = worker.read_frame(path, 'physical', None)
        self.assertEqual(mm.column('vorticity')[24], 2)
        path.write_text(path.read_text().replace('mm', 'm'))
        si = worker.read_frame(path, 'physical', None)
        self.assertAlmostEqual(si.column('magnitude')[24], 1000 * np.hypot(9, 3))
        self.assertAlmostEqual(si.column('vorticity')[24], 2)

    def test_mean_rebuilds_stencil_with_existing_mean_sign(self):
        sources = [self.source(hole=True), self.source('b.dat', scale=3)]
        first = worker.read_frame(sources[0], 'pixel', None)
        with contextlib.redirect_stdout(io.StringIO()):
            mean = worker.read_mean(sources, first, 'pixel', None, 'mean')
        self.assertAlmostEqual(mean.column('magnitude')[24], 2 * np.hypot(9, 3))
        self.assertEqual(mean.column('vorticity')[25], -4)
        self.assertEqual(mean.column(worker.VORTICITY_MASK)[24], 0)
        self.assertTrue(mean.valid[0])
        self.assertEqual(mean.column(worker.VORTICITY_MASK)[0], 1)

    def test_extended_columns_preserved(self):
        path = self.source(extended=True)
        original = path.read_bytes()
        frame = worker.read_frame(path, 'pixel', None)
        self.assertEqual(len(frame.names), 14)
        np.testing.assert_array_equal(frame.column('vorticity'), 10)
        np.testing.assert_array_equal(frame.column('magnitude'), 11)
        self.assertEqual(path.read_bytes(), original)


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
