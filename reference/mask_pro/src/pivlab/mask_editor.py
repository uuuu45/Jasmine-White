"""Adapt the Mask Pro project model to a FlowLab editing session."""
from __future__ import annotations

from dataclasses import dataclass, replace
from pathlib import Path
import tempfile

import numpy as np
from PIL import Image, ImageDraw

from .mask_pro.core import Polygon, Project, rasterize, validate_project
from .mask_pro.geometry import make_edges_collinear, make_edges_parallel, offset_edge
from .mask_pro.imaging import ImageData, brighten_for_display, load_image
from .mask_pro.project import export_pivlab_mat, load_project, save_project


def integer(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not np.isfinite(value) or int(value) != value:
        raise ValueError(f'{label}必须为整数。')
    return int(value)


@dataclass(frozen=True)
class Editor:
    image: ImageData
    project: Project
    undo_stack: tuple[Project, ...] = ()
    redo_stack: tuple[Project, ...] = ()
    draft: tuple[tuple[int, int], ...] = ()
    corner: tuple[int, int] | None = None

    def commit(self, project):
        validate_project(project)
        if project == self.project:
            return self
        return replace(self, project=project, undo_stack=(*self.undo_stack[-39:], self.project), redo_stack=())

    def with_roi(self, roi):
        return replace(self.commit(replace(self.project, roi=roi)), corner=None)

    def with_safety(self, distance):
        return self.commit(replace(self.project, safety_px=integer(distance, '安全距离')))

    def pick(self, mode, point):
        x, y = (integer(value, '像素坐标') for value in point)
        if not (0 <= x < self.project.width and 0 <= y < self.project.height):
            raise ValueError('坐标超出原图。')
        if mode == 'polygon':
            if len(self.draft) >= 5000:
                raise ValueError('每个多边形最多 5000 个顶点。')
            return replace(self, draft=(*self.draft, (x, y)))
        if self.corner is None:
            return replace(self, corner=(x, y))
        x0, y0 = self.corner
        return self.with_roi((min(x0, x), min(y0, y), max(x0, x), max(y0, y)))

    def close_polygon(self):
        if len(self.draft) < 3:
            raise ValueError('请先在图像上选择至少三个顶点。')
        return replace(self.set_polygon(None, Polygon('exclude', list(self.draft))), draft=())

    def cancel_draft(self):
        return replace(self, draft=(), corner=None)

    def set_polygon(self, index, polygon):
        polygons = list(self.project.polygons)
        if index is None:
            polygons.append(polygon)
        else:
            prior = self.polygon(index)
            for point in prior.fixed_vertices:
                if point >= len(polygon.points) or prior.points[point] != polygon.points[point]:
                    raise ValueError('操作会移动固定点，请先解除固定。')
            polygons[index] = polygon
        return self.commit(replace(self.project, polygons=polygons))

    def polygon(self, index):
        if not isinstance(index, int) or not 0 <= index < len(self.project.polygons):
            raise ValueError('请先选择一个 Mask 多边形。')
        return self.project.polygons[index]

    def delete_polygon(self, index):
        self.polygon(index)
        polygons = list(self.project.polygons)
        del polygons[index]
        return self.commit(replace(self.project, polygons=polygons))

    def edit_edge(self, index, edge, operation, ref_index, ref_edge, dx, dy):
        def edge_index(poly, number):
            number = integer(number, '起点序号') - 1
            if not 0 <= number < len(poly.points):
                raise ValueError('边的起点序号超出顶点表范围。')
            return number

        edge = edge_index(self.polygon(index), edge)
        if operation == 'offset':
            project, _ = offset_edge(self.project, index, edge, float(dx), float(dy), validate=True)
        else:
            reference = integer(ref_index, '参考 Mask 序号') - 1
            ref_edge = edge_index(self.polygon(reference), ref_edge)
            align = make_edges_parallel if operation == 'parallel' else make_edges_collinear
            project = align(self.project, (reference, ref_edge), (index, edge))
        return self.commit(project)

    def undo(self):
        if self.draft:
            return replace(self, draft=self.draft[:-1])
        if self.corner:
            return replace(self, corner=None)
        if not self.undo_stack:
            return self
        return replace(self, project=self.undo_stack[-1], undo_stack=self.undo_stack[:-1],
                       redo_stack=(*self.redo_stack, self.project))

    def redo(self):
        if not self.redo_stack or self.draft or self.corner:
            return self
        return replace(self, project=self.redo_stack[-1], undo_stack=(*self.undo_stack, self.project),
                       redo_stack=self.redo_stack[:-1])


def open_editor(image_path=None, project_path=None):
    project = load_project(project_path) if project_path else None
    if not image_path and not project:
        raise ValueError('请先打开底图或 Mask Pro 工程。')
    image = load_image(image_path or project.image_path)
    height, width = image.gray.shape
    if project:
        if (width, height) != (project.width, project.height):
            raise ValueError('工程与底图的像素尺寸不同。')
        project = replace(project, image_path=image.path)
    else:
        project = Project(width, height, image.path)
    return Editor(image, project)


def preview(editor, review=False, brightness=0, active=None):
    project = editor.project
    mask = rasterize(project)
    if review:
        pixels = mask.copy()
        if project.roi:
            left, top, right, bottom = project.roi
            pixels.fill(112)
            pixels[top:bottom + 1, left:right + 1] = mask[top:bottom + 1, left:right + 1]
        return Image.fromarray(pixels).convert('RGB')

    gray = brighten_for_display(editor.image.gray, integer(brightness, '显示亮度'))
    image = Image.fromarray(gray).convert('RGB')
    image.paste((232, 58, 66), mask=Image.fromarray(mask // 3))
    draw = ImageDraw.Draw(image)
    line = max(1, round(max(project.width, project.height) / 850))
    if project.roi:
        draw.rectangle(project.roi, outline='#52e69a', width=line * 2)
    for index, polygon in enumerate(project.polygons):
        draw.line([*polygon.points, polygon.points[0]], fill='#ffc65c' if index == active else '#ff7278', width=line)
        if index == active:
            for vertex, (x, y) in enumerate(polygon.points):
                radius = line * 2
                draw.ellipse((x - radius, y - radius, x + radius, y + radius),
                             fill='#76d7ff' if vertex in polygon.fixed_vertices else '#ffc65c')
                draw.text((x + radius, y - radius), str(vertex + 1), fill='white', stroke_width=1, stroke_fill='black')
    if len(editor.draft) > 1:
        draw.line(editor.draft, fill='#ffc65c', width=line * 2)
    points = editor.draft
    if editor.corner is not None:
        points = (*points, editor.corner)
    for x, y in points:
        draw.ellipse((x - line * 3, y - line * 3, x + line * 3, y + line * 3), fill='#ffc65c')
    return image


def apply_geometry(editor, store):
    if editor.draft or editor.corner is not None:
        raise ValueError('请先闭合或取消正在绘制的形状。')
    project = editor.project
    mask = rasterize(project)
    left, top, right, bottom = project.roi or (0, 0, project.width - 1, project.height - 1)
    if mask[top:bottom + 1, left:right + 1].all():
        raise ValueError('Mask 排除了 ROI 中的全部像素。')
    store = Path(store).resolve()
    store.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix='geometry-', dir=store))
    mat, json_path = folder / 'roi_mask.mat', folder / 'piv_mask_project.json'
    try:
        save_project(project, json_path)
        export_pivlab_mat(project, mat)
    except Exception:
        mat.unlink(missing_ok=True)
        json_path.unlink(missing_ok=True)
        folder.rmdir()
        raise
    return mat, json_path
