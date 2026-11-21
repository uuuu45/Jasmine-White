import unittest

import numpy as np

from jasmine_vector_trial import correlation_field, validate_field


class VorticityInputsTests(unittest.TestCase):
    def test_roi_reports_native_origin_without_moving_the_sample(self):
        image = np.random.default_rng(0).random((80, 88), dtype=np.float32)
        crop = image[4:76, 3:83]
        options = {"windows": [16, 8], "firstStep": 8}

        local, _ = correlation_field([crop, crop], options, None, None)
        absolute, _ = correlation_field(
            [image, image], options, {"rect": [4, 5, 79, 71]}, None
        )

        np.testing.assert_array_equal(absolute.x, local.x + 4)
        np.testing.assert_array_equal(absolute.y, local.y + 5)
        np.testing.assert_array_equal(absolute.u, local.u)
        np.testing.assert_array_equal(absolute.v, local.v)

    def test_interpolation_keeps_a_separate_field_for_derivatives(self):
        u = np.full((5, 5), 2.0, dtype=np.float32)
        v = np.full_like(u, 3.0)
        masked = np.zeros_like(u, dtype=bool)
        masked[2, 2] = True
        no_alternates = np.full_like(u, np.nan)

        visible_u, visible_v, status, filled = validate_field(
            u, v, ~masked, masked, None, {"localMedian": False, "interpolate": True},
            lambda _: (no_alternates, no_alternates),
        )

        self.assertEqual(status[2, 2], 0)
        self.assertTrue(np.isnan(visible_u[2, 2]))
        self.assertTrue(np.isnan(visible_v[2, 2]))
        np.testing.assert_array_equal(filled, [u, v])


if __name__ == "__main__":
    unittest.main()
