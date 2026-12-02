import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from PIL import Image


class GeometryScopeTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.shared = self.root / 'shared'
        self.tall = self.root / 'tall'
        self.short = self.root / 'short'
        for directory in (self.shared, self.tall, self.short):
            directory.mkdir()
        Image.new('L', (1936, 1472)).save(self.tall / 'sample.tiff')
        Image.new('L', (1936, 932)).save(self.short / 'sample.tiff')
        self.shared_roi = [0, 19, 1886, 1432]
        self.run_worker(self.tall, 'apply', self.shared_roi)

    def run_worker(self, folder, action, roi=None, local_only=False):
        request = {'case': str(folder), 'shared': str(self.shared), 'image': str(folder / 'sample.tiff'),
                   'action': action, 'localOnly': local_only, 'data': {'geometry': {'roi': roi, 'polygons': []}}}
        (self.root / 'request.json').write_text(json.dumps(request), encoding='utf-8')
        script = Path(__file__).with_name('jasmine_geometry.py').resolve()
        result = subprocess.run([sys.executable, '-B', '-X', 'utf8', str(script)], cwd=self.root,
                                capture_output=True, text=True, encoding='utf-8', timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_incompatible_shared_roi_can_be_edited_and_applied_locally(self):
        shared_project = self.shared / 'piv_mask_project.json'
        shared_mat = self.shared / 'roi_mask.mat'
        initial_project = shared_project.read_bytes()
        initial_mat = shared_mat.read_bytes()
        result = self.run_worker(self.short, 'load', local_only=True)
        self.assertEqual(result['size'], [1936, 932])
        self.assertIsNone(result['geometry']['roi'])
        self.assertFalse(result['shared'])

        new_roi = [0, 19, 1886, 900]
        self.run_worker(self.short, 'save', new_roi, local_only=True)
        applied = self.run_worker(self.short, 'apply', new_roi, local_only=True)
        self.assertFalse(applied['shared'])
        restored = self.run_worker(self.short, 'load', local_only=True)
        self.assertTrue(restored['applied'])
        self.assertEqual(restored['geometry']['roi'], new_roi)
        self.assertTrue((self.short / 'roi_mask.mat').is_file())
        self.assertEqual(shared_project.read_bytes(), initial_project)
        self.assertEqual(shared_mat.read_bytes(), initial_mat)

    def test_same_resolution_loads_shared_roi(self):
        other = self.root / 'other'
        other.mkdir()
        Image.new('L', (1936, 1472)).save(other / 'sample.tiff')
        result = self.run_worker(other, 'load')
        self.assertTrue(result['shared'])
        self.assertEqual(result['geometry']['roi'], self.shared_roi)

    def test_incompatible_local_draft_does_not_block_editor(self):
        old_draft = self.short / 'piv_mask_project.json'
        contents = (self.shared / old_draft.name).read_bytes()
        old_draft.write_bytes(contents)
        result = self.run_worker(self.short, 'load', local_only=True)
        self.assertEqual(result['size'], [1936, 932])
        self.assertFalse(result['saved'])
        self.assertIsNone(result['geometry']['roi'])
        self.assertEqual(old_draft.read_bytes(), contents)
        self.run_worker(self.short, 'apply', [0, 19, 1886, 900], local_only=True)
        self.assertEqual(self.run_worker(self.short, 'load', local_only=True)['geometry']['roi'], [0, 19, 1886, 900])


if __name__ == '__main__':
    unittest.main()
