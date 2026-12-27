import unittest

import numpy as np

from jasmine_vector_trial import correlation_field, inside_bounds, validate_field, velocity_bounds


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

    def test_velocity_auto_scale_expands_monotonically_on_concave_cloud(self):
        rng = np.random.default_rng(7)
        # Concave C-shaped velocity distribution plus sparse high-speed tail points.
        angles = rng.uniform(-0.8 * np.pi, 0.8 * np.pi, 2000)
        radii = rng.uniform(3.0, 5.0, 2000)
        u = np.concatenate([radii * np.cos(angles), np.array([7.0, -6.5, 0.0])])
        v = np.concatenate([radii * np.sin(angles), np.array([0.0, 0.0, 7.0])])
        valid = np.ones_like(u, dtype=bool)

        b10 = velocity_bounds(u, v, valid, scale=1.0)
        b12 = velocity_bounds(u, v, valid, scale=1.2)
        b15 = velocity_bounds(u, v, valid, scale=1.5)
        self.assertIsNotNone(b10)
        self.assertIsNotNone(b12)
        self.assertIsNotNone(b15)

        m10 = inside_bounds(u, v, b10)
        m12 = inside_bounds(u, v, b12)
        m15 = inside_bounds(u, v, b15)
        # Strict monotonicity: P_1.0 <= P_1.2 <= P_1.5
        self.assertTrue(np.all(m12[m10]))
        self.assertTrue(np.all(m15[m12]))
        self.assertGreaterEqual(int(m15.sum()), int(m10.sum()))
        # Expanded span strictly widens on both axes.
        self.assertGreater(b12[2][0], b10[2][0])
        self.assertGreater(b12[2][1], b10[2][1])


if __name__ == "__main__":
    unittest.main()
