"""Zoomable image-coordinate polygon editor."""
from copy import deepcopy
import math

import numpy as np
from PySide6.QtCore import Qt, Signal, QPointF, QRectF, QTimer, QEvent
from PySide6.QtGui import QColor, QBrush, QPen, QPolygonF, QImage, QPixmap, QPainter
from PySide6.QtWidgets import QGraphicsView, QGraphicsScene, QFrame, QLabel, QMenu

from .core import Polygon, validate_polygon, validate_project, rasterize
from .geometry import offset_edge, make_edges_parallel, make_edges_collinear, ensure_fixed_unchanged
from .imaging import brighten_for_display


class Canvas(QGraphicsView):
    changed = Signal(object)
    selection_changed = Signal(int)
    status = Signal(str)
    error = Signal(str)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setScene(QGraphicsScene(self))
        self.setFrameShape(QFrame.Shape.NoFrame)
        self.setBackgroundBrush(QColor('#171512'))
        self.setMouseTracking(True)
        self.setFocusPolicy(Qt.FocusPolicy.StrongFocus)
        self.setRenderHint(QPainter.RenderHint.Antialiasing, True)
        self.setTransformationAnchor(QGraphicsView.ViewportAnchor.NoAnchor)
        self.project=None
        self.image=None
        self.mode='edit'
        self.selected=-1
        self.vertex=-1
        self.selected_vertices=[]
        self.selected_edges=[]
        self.edge=-1
        self._drag_edge=None
        self._drag_start_scene=None
        self._roi_start=None
        self.draft=[]
        self.pointer=None
        self._pointer_view=None
        self._raw_pointer=None
        self._shift=False
        self._drag=None
        self._drag_origin=None
        self._candidate=None
        self._pan=None
        self._space=False
        self.overlay_visible=True
        self.overlay_opacity=.35
        self.overlay=None
        self.base_item=None
        self.brightness_level=0
        self.binary_mode=False
        self.cursor_label=QLabel(self.viewport())
        self.cursor_label.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.cursor_label.setStyleSheet('background: rgba(15, 23, 34, 225); color: #ffffff; '
                                       'border: 1px solid #658293; border-radius: 4px; padding: 5px 7px; '
                                       'font-family: Consolas; font-size: 10pt;')
        self.cursor_label.hide()
        self._preview_timer=QTimer(self)
        self._preview_timer.setSingleShot(True)
        self._preview_timer.setInterval(50)
        self._preview_timer.timeout.connect(self.update_overlay)

    def set_project(self, project):
        if self.project is not None and [len(p.points) for p in self.project.polygons]!=[len(p.points) for p in project.polygons]:
            self.selected_vertices=[]
            self.selected_edges=[]
        self.project=project
        self._candidate=None
        self._drag=None
        self._drag_edge=None
        self._roi_start=None
        self.edge=-1
        self.selected_vertices=[(i,j) for i,j in self.selected_vertices
                                if 0<=i<len(project.polygons) and 0<=j<len(project.polygons[i].points)]
        self.selected_edges=[(i,j) for i,j in self.selected_edges
                             if 0<=i<len(project.polygons) and 0<=j<len(project.polygons[i].points)]
        if self.selected>=len(project.polygons):
            self.selected=-1
        if self.selected<0 or self.vertex>=len(project.polygons[self.selected].points):
            self.vertex=-1
        self.update_overlay()
        self._refresh_pointer()
        self.viewport().update()

    def set_image(self, image, fit=False):
        self.image=image
        self.pointer=None
        self._raw_pointer=None
        self._pointer_view=None
        self.cursor_label.hide()
        self.scene().clear()
        h,w=image.gray.shape
        self.base_item=self.scene().addPixmap(QPixmap())
        self.base_item.setOffset(-.5,-.5)
        self._set_base_pixels(brighten_for_display(image.gray,self.brightness_level))
        self.overlay=self.scene().addPixmap(QPixmap())
        self.overlay.setOffset(-.5,-.5)
        self.overlay.setZValue(1)
        self.scene().setSceneRect(QRectF(-.5,-.5,w,h))
        self.update_overlay()
        if fit:
            self.fit_image()

    def _set_base_pixels(self,pixels):
        if self.base_item is None:
            return
        pixels=np.ascontiguousarray(pixels)
        h,w=pixels.shape
        q=QImage(pixels.data,w,h,pixels.strides[0],QImage.Format.Format_Grayscale8).copy()
        self.base_item.setPixmap(QPixmap.fromImage(q))

    def set_brightness(self,level):
        if type(level) is not int or not 0<=level<=100:
            raise ValueError('显示亮度必须在 0–100 之间。')
        self.brightness_level=level
        if self.image is not None and not self.binary_mode:
            self._set_base_pixels(brighten_for_display(self.image.gray,level))

    def set_binary_mode(self,enabled):
        self.binary_mode=bool(enabled)
        self._drag=None; self._drag_edge=None; self._candidate=None
        self._roi_start=None
        self._pan=None
        self.setRenderHint(QPainter.RenderHint.Antialiasing,not enabled)
        self.setRenderHint(QPainter.RenderHint.SmoothPixmapTransform,False)
        if self.image is not None and not enabled:
            self._set_base_pixels(brighten_for_display(self.image.gray,self.brightness_level))
        self.update_overlay()
        self._show_cursor_coordinates()
        self.viewport().setCursor(Qt.CursorShape.ArrowCursor if enabled or self.mode=='edit' else Qt.CursorShape.CrossCursor)
        self.viewport().update()

    def update_overlay(self):
        if self.project is None or self.overlay is None:
            return
        project=self._candidate or self.project
        try:
            mask=rasterize(project)
        except ValueError:
            return  # invalid drag remains visible as an outline; committed model stays unchanged
        if self.binary_mode:
            self.overlay.setVisible(False)
            if project.roi is not None:
                left, top, right, bottom = project.roi
                mask[:top, :] = 128
                mask[bottom+1:, :] = 128
                mask[top:bottom+1, :left] = 128
                mask[top:bottom+1, right+1:] = 128
            self._set_base_pixels(mask)
            self.viewport().update()
            return
        rgba=np.zeros((*mask.shape,4),dtype=np.uint8)
        rgba[:,:,:3]=[219,96,31]
        rgba[:,:,3]=mask
        h,w=mask.shape
        q=QImage(rgba.data,w,h,rgba.strides[0],QImage.Format.Format_RGBA8888).copy()
        self.overlay.setPixmap(QPixmap.fromImage(q))
        self.overlay.setOpacity(self.overlay_opacity)
        self.overlay.setVisible(self.overlay_visible)
        self.viewport().update()

    def set_overlay(self, visible=None, opacity=None):
        if visible is not None:
            self.overlay_visible=visible
        if opacity is not None:
            self.overlay_opacity=opacity
        if self.overlay:
            self.overlay.setVisible(self.overlay_visible and not self.binary_mode)
            self.overlay.setOpacity(self.overlay_opacity)

    def fit_image(self):
        if self.image is not None:
            self.fitInView(self.sceneRect(),Qt.AspectRatioMode.KeepAspectRatio)
            self._refresh_pointer()
            self.report_position()

    def actual_size(self):
        self.resetTransform()
        self._refresh_pointer()
        self.report_position()

    def set_mode(self, mode):
        self.mode=mode
        self.vertex=-1
        self._drag=None
        self._drag_edge=None
        self._roi_start=None
        self.selected_vertices=[]
        self.selected_edges=[]
        self.edge=-1
        self._candidate=None
        self.update_overlay()
        self._refresh_pointer()
        self.viewport().setCursor(Qt.CursorShape.ArrowCursor if mode=='edit' else Qt.CursorShape.CrossCursor)
        self.viewport().update()

    def clamp(self, point):
        return (min(max(point.x(),0),self.project.width-1),
                min(max(point.y(),0),self.project.height-1))

    def _inside(self,p):
        return self.project is not None and 0<=p.x()<=self.project.width-1 and 0<=p.y()<=self.project.height-1

    def _roi_bounds(self, position):
        x, y = (round(value) for value in self.clamp(position))
        start_x, start_y = self._roi_start
        left, right = sorted((start_x, x))
        top, bottom = sorted((start_y, y))
        return left, top, right, bottom

    def _effective_point(self, point, modifiers=Qt.KeyboardModifier.NoModifier):
        if self._drag_edge is not None:
            i,j=self._drag_edge
            dx,dy=point.x()-self._drag_start_scene.x(),point.y()-self._drag_start_scene.y()
            try:
                _,(dx,dy)=offset_edge(self.project,i,j,dx,dy)
            except ValueError:
                dx=dy=0
            return self._drag_start_scene+QPointF(dx,dy)
        reference=None
        if self._drag is not None:
            i,j=self._drag
            reference=self.project.polygons[i].points[j]
        elif self.mode=='exclude' and self.draft:
            reference=self.draft[-1]
        if reference is not None and (self._shift or modifiers & Qt.KeyboardModifier.ShiftModifier):
            dx,dy=point.x()-reference[0],point.y()-reference[1]
            if abs(dx)>=abs(dy):
                point=QPointF(point.x(),reference[1])
            else:
                point=QPointF(reference[0],point.y())
            return QPointF(*self.clamp(point))
        return point

    def _refresh_pointer(self, view_position=None, modifiers=Qt.KeyboardModifier.NoModifier):
        if view_position is not None:
            self._pointer_view=view_position.toPoint() if hasattr(view_position,'toPoint') else view_position
        if self._pointer_view is None or self.project is None:
            self.cursor_label.hide()
            return
        self._raw_pointer=self.mapToScene(self._pointer_view)
        self.pointer=self._effective_point(self._raw_pointer,modifiers)
        if self._drag is not None and self._candidate is not None:
            i,j=self._drag
            target=(self.clamp(self.pointer) if self._pointer_view!=self._drag_origin
                    else self.project.polygons[i].points[j])
            if self._candidate.polygons[i].points[j]!=target:
                self._candidate.polygons[i].points[j]=target
                if not self._preview_timer.isActive():
                    self._preview_timer.start()
        elif self._drag_edge is not None:
            i,j=self._drag_edge
            dx,dy=self._raw_pointer.x()-self._drag_start_scene.x(),self._raw_pointer.y()-self._drag_start_scene.y()
            if self._pointer_view==self._drag_origin:
                dx=dy=0
            try:
                candidate=self._translated_edge(i,j,dx,dy)
            except ValueError:
                candidate=deepcopy(self.project)
            if candidate!=self._candidate:
                self._candidate=candidate
                if not self._preview_timer.isActive():
                    self._preview_timer.start()
        self.report_position()
        self.viewport().update()

    def _show_cursor_coordinates(self):
        if self.binary_mode or self.pointer is None or not self._inside(self.pointer) or self._pointer_view is None:
            self.cursor_label.hide()
            return
        x,y=self.pointer.x(),self.pointer.y()
        ix=min(self.project.width-1,max(0,math.floor(x+.5)))
        iy=min(self.project.height-1,max(0,math.floor(y+.5)))
        self.cursor_label.setText(f'x={x:.2f}  y={y:.2f} px\n像素 ({ix}, {iy})')
        self.cursor_label.adjustSize()
        px=min(max(0,self._pointer_view.x()+16),max(0,self.viewport().width()-self.cursor_label.width()-3))
        py=min(max(0,self._pointer_view.y()+20),max(0,self.viewport().height()-self.cursor_label.height()-3))
        self.cursor_label.move(px,py)
        self.cursor_label.show()
        self.cursor_label.raise_()

    def report_position(self):
        zoom=self.transform().m11()*100
        text=f"缩放 {zoom:.0f}%"
        if self.pointer is not None and self._inside(self.pointer):
            x,y=self.pointer.x(),self.pointer.y()
            text+=f"    原图坐标 x={x:.2f}, y={y:.2f} px"
        self.status.emit(text)
        self._show_cursor_coordinates()

    def finish_polygon(self):
        if not self.draft or not self.project:
            return False
        poly=Polygon('exclude',list(self.draft))
        try:
            validate_polygon(poly,self.project.width,self.project.height)
        except ValueError as e:
            self.error.emit(str(e))
            return False
        new=deepcopy(self.project)
        new.polygons.append(poly)
        self.draft=[]
        self.selected=len(new.polygons)-1
        self.vertex=-1
        self.changed.emit(new)
        self.selection_changed.emit(self.selected)
        self._refresh_pointer()
        self.viewport().update()
        return True

    def cancel_draft(self):
        self.draft=[]
        self._roi_start=None
        self._candidate=None
        self._drag=None
        self._drag_edge=None
        self.update_overlay()
        self._refresh_pointer()
        self.viewport().update()

    def move_vertex(self, index, vertex, position):
        new=deepcopy(self.project)
        new.polygons[index].points[vertex]=self.clamp(position)
        try:
            ensure_fixed_unchanged(self.project,new)
            validate_polygon(new.polygons[index],new.width,new.height)
        except ValueError as e:
            self.error.emit(str(e))
            return False
        self.changed.emit(new)
        return True

    def _translated_edge(self,index,edge,dx,dy):
        return offset_edge(self.project,index,edge,dx,dy)[0]

    def move_edge(self,index,edge,dx,dy):
        try:
            new=offset_edge(self.project,index,edge,dx,dy,validate=True)[0]
        except ValueError as e:
            self.error.emit(str(e)); return False
        self.changed.emit(new)
        return True

    def align_vertices(self,axis):
        if self.project is None or len(self.selected_vertices)<2:
            self.error.emit('请 Ctrl+单击选择至少两个顶点。固定点优先作为基准。')
            return False
        if axis not in ('horizontal','vertical'):
            return False
        coordinate=1 if axis=='horizontal' else 0
        polygons=self.project.polygons
        fixed=[(i,j) for i,j in self.selected_vertices if j in polygons[i].fixed_vertices]
        i,j=(fixed or self.selected_vertices)[0]
        anchor=polygons[i].points[j][coordinate]
        if any(polygons[i].points[j][coordinate]!=anchor for i,j in fixed):
            name='Y' if coordinate==1 else 'X'
            self.error.emit(f'所选固定点的 {name} 坐标不同，无法同时对齐。')
            return False
        new=deepcopy(self.project)
        for i,j in self.selected_vertices:
            x,y=polygons[i].points[j]
            new.polygons[i].points[j]=(x,anchor) if coordinate==1 else (anchor,y)
        try:
            ensure_fixed_unchanged(self.project,new)
            validate_project(new)
        except ValueError as e:
            self.error.emit(f'无法对齐：{e}'); return False
        self.changed.emit(new)
        return True

    def parallel_selected_edges(self):
        return self._align_selected_edges(make_edges_parallel,'平行')

    def collinear_selected_edges(self):
        return self._align_selected_edges(make_edges_collinear,'共线')

    def _align_selected_edges(self,operation,relation):
        if self.binary_mode or self.project is None:
            return False
        if len(self.selected_edges)!=2:
            self.error.emit('请 Ctrl+单击两条边，先选参考边，再选需要调整的边。')
            return False
        try:
            new=operation(self.project,*self.selected_edges)
        except ValueError as e:
            self.error.emit(f'无法设为{relation}：{e}'); return False
        self.changed.emit(new)
        return True

    def _fixed_targets(self):
        if self.selected_vertices:
            return list(self.selected_vertices)
        if self.selected_edges or (self.selected>=0 and self.edge>=0):
            i,j=self.selected_edges[-1] if self.selected_edges else (self.selected,self.edge)
            return [(i,j),(i,(j+1)%len(self.project.polygons[i].points))]
        if self.selected>=0 and self.vertex>=0:
            return [(self.selected,self.vertex)]
        return []

    def toggle_fixed_vertices(self):
        if self.binary_mode or self.project is None:
            return False
        selected=self._fixed_targets()
        if not selected:
            self.error.emit('请先选中要固定或解除固定的顶点或边。'); return False
        unlock=all(j in self.project.polygons[i].fixed_vertices for i,j in selected)
        new=deepcopy(self.project)
        for i,j in selected:
            fixed=set(new.polygons[i].fixed_vertices)
            if unlock: fixed.discard(j)
            else: fixed.add(j)
            new.polygons[i].fixed_vertices=sorted(fixed)
        validate_project(new)
        if not self.selected_edges and self.selected>=0 and self.edge>=0:
            self.selected_edges=[(self.selected,self.edge)]
        self.changed.emit(new)
        return True

    def _hit_vertex(self,position):
        order=list(reversed(range(len(self.project.polygons))))
        if self.selected in order:
            order.remove(self.selected); order.insert(0,self.selected)
        radius=9/max(self.transform().m11(),.001)
        for i in order:
            for j,p in enumerate(self.project.polygons[i].points):
                if math.hypot(position.x()-p[0],position.y()-p[1])<=radius:
                    return i,j
        return None

    def _hit_edge(self,position):
        radius=7/max(self.transform().m11(),.001)
        choices=[]
        for i,polygon in enumerate(self.project.polygons):
            points=polygon.points
            for j,(a,b) in enumerate(zip(points,points[1:]+points[:1])):
                distance,_=self._edge_distance(position,a,b)
                if distance<=radius:
                    choices.append((distance,i,j))
        if choices:
            _,i,j=min(choices)
            return i,j
        return None

    @staticmethod
    def _edge_distance(p,a,b):
        dx,dy=b[0]-a[0],b[1]-a[1]
        length=dx*dx+dy*dy
        t=max(0,min(1,((p.x()-a[0])*dx+(p.y()-a[1])*dy)/length)) if length else 0
        q=QPointF(a[0]+t*dx,a[1]+t*dy)
        return math.hypot(p.x()-q.x(),p.y()-q.y()),q

    def insert_vertex(self, position):
        if self.project is None or not 0<=self.selected<len(self.project.polygons):
            return False
        points=self.project.polygons[self.selected].points
        nearest=min(((*self._edge_distance(position,a,b),i)
                     for i,(a,b) in enumerate(zip(points,points[1:]+points[:1]))),key=lambda x:x[0])
        distance,q,i=nearest
        if distance>10/max(self.transform().m11(),.001):
            return False
        new=deepcopy(self.project)
        new.polygons[self.selected].points.insert(i+1,(q.x(),q.y()))
        new.polygons[self.selected].fixed_vertices=[j+1 if j>=i+1 else j
                                                  for j in new.polygons[self.selected].fixed_vertices]
        try:
            validate_polygon(new.polygons[self.selected],new.width,new.height)
        except ValueError as e:
            self.error.emit(str(e)); return False
        self.vertex=i+1
        self.changed.emit(new)
        return True

    def delete_selected(self, whole=True):
        if self.project is None or not 0<=self.selected<len(self.project.polygons):
            return
        new=deepcopy(self.project)
        if not whole and len(self.selected_vertices)>1:
            groups={}
            for i,j in self.selected_vertices: groups.setdefault(i,set()).add(j)
            for i,vertices in groups.items():
                if set(new.polygons[i].fixed_vertices) & vertices:
                    self.error.emit('不能删除固定点，请先解除固定。'); return
                if len(new.polygons[i].points)-len(vertices)<3:
                    self.error.emit('删除后每个多边形都必须至少保留三个顶点。'); return
                for j in sorted(vertices,reverse=True): del new.polygons[i].points[j]
                new.polygons[i].fixed_vertices=[j-sum(v<j for v in vertices) for j in new.polygons[i].fixed_vertices]
            try:
                validate_project(new)
            except ValueError as e:
                self.error.emit(str(e)); return
            self.selected_vertices=[]; self.vertex=-1
            self.changed.emit(new)
            return
        if not whole and self.vertex>=0:
            if self.vertex in new.polygons[self.selected].fixed_vertices:
                self.error.emit('不能删除固定点，请先解除固定。'); return
            if len(new.polygons[self.selected].points)<=3:
                self.error.emit('多边形至少需要三个顶点；可使用“删除区域”删除整个区域。')
                return
            del new.polygons[self.selected].points[self.vertex]
            new.polygons[self.selected].fixed_vertices=[j-1 if j>self.vertex else j
                                                      for j in new.polygons[self.selected].fixed_vertices]
            try:
                validate_polygon(new.polygons[self.selected],new.width,new.height)
            except ValueError as e:
                self.error.emit(str(e)); return
        else:
            if new.polygons[self.selected].fixed_vertices:
                self.error.emit('区域包含固定点，请先解除固定再删除区域。'); return
            del new.polygons[self.selected]
            self.selected=-1
        self.vertex=-1
        self.selected_vertices=[]
        self.changed.emit(new)
        self.selection_changed.emit(self.selected)

    def wheelEvent(self,event):
        if self.image is None:
            return
        before=self.mapToScene(event.position().toPoint())
        factor=1.2 if event.angleDelta().y()>0 else 1/1.2
        scale=self.transform().m11()*factor
        if .015<=scale<=64:
            self.scale(factor,factor)
            after=self.mapToScene(event.position().toPoint())
            delta=after-before
            self.translate(delta.x(),delta.y())
        self.report_position()
        self._refresh_pointer(event.position(),event.modifiers())
        event.accept()

    def mousePressEvent(self,event):
        self.setFocus()
        if self.project is None:
            return
        if event.button()==Qt.MouseButton.MiddleButton or (self._space and event.button()==Qt.MouseButton.LeftButton):
            self._pan=event.position().toPoint()
            self.viewport().setCursor(Qt.CursorShape.ClosedHandCursor)
            event.accept(); return
        if self.binary_mode:
            event.accept(); return
        if event.button()==Qt.MouseButton.RightButton and self.mode=='exclude':
            self.finish_polygon()
            event.accept(); return
        if event.button()!=Qt.MouseButton.LeftButton:
            return
        self._refresh_pointer(event.position(),event.modifiers())
        if self.mode=='roi':
            point=self.mapToScene(event.position().toPoint())
            if self._inside(point):
                self._roi_start=tuple(round(value) for value in self.clamp(point))
            event.accept(); return
        if self.mode=='exclude':
            if self._inside(self.pointer):
                point=self.clamp(self.pointer)
                if not self.draft or math.dist(point,self.draft[-1])>1/max(self.transform().m11(),.001):
                    self.draft.append(point)
                self.viewport().update()
            event.accept(); return
        p=self.mapToScene(event.position().toPoint())
        hit=self._hit_vertex(p)
        if hit is not None:
            i,j=hit
            self.selected_edges=[]
            self.selected=i; self.vertex=j; self.edge=-1
            if event.modifiers() & Qt.KeyboardModifier.ControlModifier:
                if hit in self.selected_vertices: self.selected_vertices.remove(hit)
                else: self.selected_vertices.append(hit)
                if self.selected_vertices:
                    self.selected,self.vertex=self.selected_vertices[-1]
                else:
                    self.vertex=-1
            else:
                self.selected_vertices=[hit]
                if j not in self.project.polygons[i].fixed_vertices:
                    self._drag=hit
                    self._drag_origin=event.position().toPoint()
                    self._candidate=deepcopy(self.project)
                    self._refresh_pointer(event.position(),event.modifiers())
            self.selection_changed.emit(self.selected)
            self.viewport().update()
            event.accept(); return
        self.selected_vertices=[]
        hit=self._hit_edge(p)
        if hit is not None:
            i,j=hit
            self.selected=i; self.edge=j; self.vertex=-1
            if event.modifiers() & Qt.KeyboardModifier.ControlModifier:
                if hit in self.selected_edges: self.selected_edges.remove(hit)
                elif len(self.selected_edges)<2: self.selected_edges.append(hit)
                else: self.error.emit('已选中两条边，请先 Ctrl+单击取消其中一条。')
                if self.selected_edges:
                    self.selected,self.edge=self.selected_edges[-1]
                else:
                    self.edge=-1
            else:
                self.selected_edges=[]
                self._drag_edge=hit
                self._drag_origin=event.position().toPoint()
                self._drag_start_scene=p
                self._candidate=deepcopy(self.project)
            self.selection_changed.emit(self.selected)
            self.viewport().update()
            event.accept(); return
        self.selected=-1; self.vertex=-1
        self.edge=-1
        self.selected_edges=[]
        for i in reversed(range(len(self.project.polygons))):
            points=self.project.polygons[i].points
            boundary=min(self._edge_distance(p,a,b)[0] for a,b in zip(points,points[1:]+points[:1]))
            qpoly=QPolygonF([QPointF(*v) for v in points])
            if boundary<=8/max(self.transform().m11(),.001) or qpoly.containsPoint(p,Qt.FillRule.OddEvenFill):
                self.selected=i; break
        self.selection_changed.emit(self.selected)
        self.viewport().update()
        event.accept()

    def mouseMoveEvent(self,event):
        if self._pan is not None:
            delta=event.position().toPoint()-self._pan
            self.horizontalScrollBar().setValue(self.horizontalScrollBar().value()-delta.x())
            self.verticalScrollBar().setValue(self.verticalScrollBar().value()-delta.y())
            self._pan=event.position().toPoint()
        self._refresh_pointer(event.position(),event.modifiers())
        self.viewport().update()
        event.accept()

    def mouseReleaseEvent(self,event):
        if self._pan is not None:
            self._pan=None
            self.viewport().setCursor(Qt.CursorShape.ArrowCursor if self.mode=='edit' else Qt.CursorShape.CrossCursor)
        if self._roi_start is not None and event.button()==Qt.MouseButton.LeftButton:
            bounds=self._roi_bounds(self.mapToScene(event.position().toPoint()))
            self._roi_start=None
            if not self.binary_mode and bounds[0]<bounds[2] and bounds[1]<bounds[3]:
                candidate=deepcopy(self.project)
                candidate.roi=bounds
                self.changed.emit(candidate)
            self.viewport().update()
            event.accept(); return
        if self._drag is not None:
            i,j=self._drag
            p=self._effective_point(self.mapToScene(event.position().toPoint()),event.modifiers())
            self._drag=None; self._candidate=None
            if event.position().toPoint()!=self._drag_origin:
                self.move_vertex(i,j,p)
            self._drag_origin=None
            self.update_overlay()
        elif self._drag_edge is not None:
            i,j=self._drag_edge
            point=self.mapToScene(event.position().toPoint())
            dx,dy=point.x()-self._drag_start_scene.x(),point.y()-self._drag_start_scene.y()
            moved=event.position().toPoint()!=self._drag_origin
            self._drag_edge=None; self._candidate=None
            if moved:
                self.move_edge(i,j,dx,dy)
            self._drag_origin=None
            self.update_overlay()
        event.accept()

    def mouseDoubleClickEvent(self,event):
        if self.binary_mode or event.button()!=Qt.MouseButton.LeftButton or self._space:
            return
        self._drag=None; self._drag_edge=None; self._candidate=None
        if self.mode=='exclude':
            self.finish_polygon()
        elif self.mode=='edit':
            self.insert_vertex(self.mapToScene(event.position().toPoint()))
        event.accept()

    def keyPressEvent(self,event):
        key=event.key()
        if self.binary_mode and key!=Qt.Key.Key_Space:
            event.accept(); return
        if key==Qt.Key.Key_Space:
            self._space=True
            self.viewport().setCursor(Qt.CursorShape.OpenHandCursor)
        elif key==Qt.Key.Key_Shift:
            self._shift=True
            self._refresh_pointer()
        elif key in (Qt.Key.Key_Return,Qt.Key.Key_Enter):
            self.finish_polygon()
        elif key==Qt.Key.Key_Escape:
            self.cancel_draft()
        elif key==Qt.Key.Key_Backspace and self.draft:
            self.draft.pop(); self._refresh_pointer(); self.viewport().update()
        elif key==Qt.Key.Key_Delete and self.mode!='roi':
            self.delete_selected(whole=self.vertex<0)
        elif self.mode=='edit' and key in (Qt.Key.Key_H,Qt.Key.Key_V):
            self.align_vertices('horizontal' if key==Qt.Key.Key_H else 'vertical')
        elif self.mode=='edit' and key==Qt.Key.Key_P:
            self.parallel_selected_edges()
        elif self.mode=='edit' and key==Qt.Key.Key_C:
            self.collinear_selected_edges()
        elif self.mode=='edit' and key==Qt.Key.Key_L:
            self.toggle_fixed_vertices()
        else:
            super().keyPressEvent(event)
        event.accept()

    def keyReleaseEvent(self,event):
        if event.key()==Qt.Key.Key_Space:
            self._space=False
            self.viewport().setCursor(Qt.CursorShape.ArrowCursor if self.mode=='edit' else Qt.CursorShape.CrossCursor)
        elif event.key()==Qt.Key.Key_Shift:
            self._shift=False
            self._refresh_pointer()
        else:
            super().keyReleaseEvent(event)

    def focusOutEvent(self,event):
        self._space=False
        self._shift=False
        self._roi_start=None
        self._pan=None
        self._refresh_pointer()
        super().focusOutEvent(event)

    def leaveEvent(self,event):
        self._clear_pointer()
        super().leaveEvent(event)

    def _clear_pointer(self):
        self.pointer=None
        self._raw_pointer=None
        self._pointer_view=None
        self.cursor_label.hide()
        self.report_position()
        self.viewport().update()

    def viewportEvent(self,event):
        if event.type()==QEvent.Type.Leave and hasattr(self,'cursor_label'):
            self._clear_pointer()
        return super().viewportEvent(event)

    def contextMenuEvent(self,event):
        if self.binary_mode:
            event.accept(); return
        if self.mode=='edit' and self.project is not None:
            if not self.selected_edges and len(self.selected_vertices)<2 and 0<=self.selected<len(self.project.polygons) and self.edge>=0:
                points=self.project.polygons[self.selected].points
                self.selected_vertices=[(self.selected,self.edge),(self.selected,(self.edge+1)%len(points))]
            menu=QMenu(self)
            for text,axis in [('水平对齐（H）','horizontal'),('竖直对齐（V）','vertical')]:
                action=menu.addAction(text)
                action.setEnabled(len(self.selected_vertices)>=2)
                action.triggered.connect(lambda checked=False,a=axis:self.align_vertices(a))
            action=menu.addAction('设为平行（P）')
            action.setEnabled(len(self.selected_edges)==2)
            action.triggered.connect(self.parallel_selected_edges)
            action=menu.addAction('设为共线（C）')
            action.setEnabled(len(self.selected_edges)==2)
            action.triggered.connect(self.collinear_selected_edges)
            menu.addSeparator()
            targets=self._fixed_targets()
            unlock=bool(targets) and all(j in self.project.polygons[i].fixed_vertices for i,j in targets)
            selection='选中边' if self.selected_edges or self.edge>=0 else '选中顶点'
            action=menu.addAction('解除固定（L）' if unlock else f'固定{selection}（L）')
            action.setEnabled(bool(targets))
            action.triggered.connect(self.toggle_fixed_vertices)
            menu.exec(event.globalPos())
        event.accept()

    def drawForeground(self,painter,rect):
        super().drawForeground(painter,rect)
        if self.binary_mode:
            return
        project=self._candidate or self.project
        if project is None:
            painter.setPen(QColor('#aebccd'))
            painter.drawText(self.mapToScene(50,70),'打开图像，定义分析 ROI 或排除区域')
            return
        radius=4.5/max(self.transform().m11(),.001)
        vertex_anchor=None
        if len(self.selected_vertices)>1:
            vertex_anchor=next(((i,j) for i,j in self.selected_vertices if j in project.polygons[i].fixed_vertices),
                               self.selected_vertices[0])
        painter.save()
        for i,poly in enumerate(project.polygons):
            pen=QPen(QColor('#ffc070'),2 if i==self.selected else 1.3)
            pen.setCosmetic(True)
            painter.setPen(pen); painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.drawPolygon(QPolygonF([QPointF(*p) for p in poly.points]))
            if i==self.selected and self.edge>=0 and not self.selected_edges:
                edge_pen=QPen(QColor('#ffffff'),3); edge_pen.setCosmetic(True)
                painter.setPen(edge_pen)
                painter.drawLine(QPointF(*poly.points[self.edge]),QPointF(*poly.points[(self.edge+1)%len(poly.points)]))
                painter.setPen(pen)
            for order,(index,edge) in enumerate(self.selected_edges):
                if index==i:
                    highlight=QPen(QColor('#4ac6ff' if order==0 else '#ffffff'),3); highlight.setCosmetic(True)
                    painter.setPen(highlight)
                    painter.drawLine(QPointF(*poly.points[edge]),QPointF(*poly.points[(edge+1)%len(poly.points)]))
                    painter.setPen(pen)
            if i==self.selected or any(index==i for index,_ in self.selected_vertices):
                for j,p in enumerate(poly.points):
                    chosen=(i,j) in self.selected_vertices or (i==self.selected and j==self.vertex)
                    anchor=(i,j)==vertex_anchor
                    painter.setBrush(QColor('#4ac6ff') if anchor else QColor('#ffffff') if chosen else QColor('#153a3e'))
                    painter.drawEllipse(QPointF(*p),radius,radius)
            for j in poly.fixed_vertices:
                x,y=poly.points[j]
                fixed_pen=QPen(QColor('#4ac6ff' if (i,j)==vertex_anchor else '#ffffff'),
                               2 if (i,j)==vertex_anchor else 1)
                fixed_pen.setCosmetic(True)
                painter.setPen(fixed_pen); painter.setBrush(QColor('#ef6070'))
                painter.drawRect(QRectF(x-radius,y-radius,2*radius,2*radius))
                painter.setPen(pen)
        bounds=project.roi
        if self._roi_start is not None and self.pointer is not None:
            bounds=self._roi_bounds(self.pointer)
        if bounds is not None:
            left, top, right, bottom=bounds
            pen=QPen(QColor('#69c8ff'),2,Qt.PenStyle.DashLine)
            pen.setCosmetic(True)
            painter.setPen(pen)
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.drawRect(QRectF(left,top,right-left,bottom-top))
        if self.draft:
            pen=QPen(QColor('#ffc070'),2,Qt.PenStyle.DashLine)
            pen.setCosmetic(True); painter.setPen(pen)
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.drawPolyline(QPolygonF([QPointF(*p) for p in self.draft]))
            if self.pointer is not None:
                painter.drawLine(QPointF(*self.draft[-1]),self.pointer)
            painter.setBrush(QColor('#ffffff'))
            for p in self.draft:
                painter.drawEllipse(QPointF(*p),radius*.7,radius*.7)
        painter.restore()
