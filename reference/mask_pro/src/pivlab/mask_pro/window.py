"""Chinese desktop workflow and undoable document state."""
from copy import deepcopy
from pathlib import Path

from PySide6.QtCore import Qt, QTimer, QSignalBlocker, QEvent, QRect, QSize
from PySide6.QtGui import QAction, QActionGroup, QColor, QCursor, QGuiApplication, QIcon, QPixmap
from PySide6.QtWidgets import (
    QMainWindow, QWidget, QHBoxLayout, QVBoxLayout, QLabel, QToolBar,
    QListWidget, QCheckBox, QSlider, QPushButton,
    QLineEdit, QFileDialog, QMessageBox, QFormLayout, QSplitter, QFrame,
    QGridLayout, QScrollArea, QSpinBox, QWidgetAction,
)

from . import __version__
from .canvas import Canvas
from .core import Project, pivlab_roi, validate_project
from .imaging import load_image
from .project import save_project, load_project, export_pivlab_mat
from .theme import editor_stylesheet, toolbar_icons

IMAGE_FILTER='图像 (*.tif *.tiff *.png *.jpg *.jpeg *.bmp);;所有文件 (*)'
REVIEW_LEGEND='灰色：ROI 外　黑色：参与分析　白色：Mask 排除'

class MainWindow(QMainWindow):
    def __init__(self):
        super().__init__()
        self.project=None
        self.base_image=None
        self.validation_image=None
        self._frame_index=0
        self._images={}
        self.project_path=None
        self.saved_state=None
        self._history=[]
        self._index=-1
        self._syncing=False
        self.setWindowTitle(f'PIV 分析区域与遮罩编辑器 · {__version__}')
        self.setStyleSheet(editor_stylesheet())
        self.canvas=Canvas(self)
        self.setAcceptDrops(True)
        self.canvas.setAcceptDrops(True)
        self.canvas.viewport().setAcceptDrops(True)
        self.canvas.installEventFilter(self)
        self.canvas.viewport().installEventFilter(self)
        self.canvas.changed.connect(self.commit_project)
        self.canvas.selection_changed.connect(self.select_row)
        self.canvas.status.connect(lambda text:self.position_label.setText(text))
        self.canvas.error.connect(lambda text:self.statusBar().showMessage(text,7000))
        self._create_actions()
        self._create_layout()
        self._sync()
        screen=QGuiApplication.screenAt(QCursor.pos()) or self.screen()
        self._position_startup_window(screen.availableGeometry())

    def _position_startup_window(self, work_area: QRect) -> None:
        width=min(1120, work_area.width()*85//100)
        height=min(700, work_area.height()*86//100)
        self.setMinimumSize(min(820,width),min(500,height))
        geometry=QRect(0,0,width,height)
        geometry.moveCenter(work_area.center())
        self.setGeometry(geometry)

    def _action(self,text,slot,shortcut=None,checkable=False):
        action=QAction(text,self)
        action.setCheckable(checkable)
        if shortcut:
            action.setShortcut(shortcut)
        action.triggered.connect(slot)
        return action

    def _create_actions(self):
        file=self.menuBar().addMenu('文件(&F)')
        self.base_action=self._action('打开图像',self.choose_base,'Ctrl+O')
        self.open_action=self._action('打开工程',self.choose_project,'Ctrl+Shift+O')
        self.save_action=self._action('保存工程',self.save,'Ctrl+S')
        self.save_as_action=self._action('工程另存为',lambda:self.save(as_new=True),'Ctrl+Shift+S')
        self.export_action=self._action('导出 ROI 与遮罩（MAT）…',self.export,'Ctrl+E')
        self.export_session_action=self._action('导出到 PIVlab 会话副本…',lambda:self.export(session=True))
        for a in (self.base_action,self.open_action,self.save_action,self.save_as_action):
            file.addAction(a)
        self.addAction(self.export_action)
        file.addAction(self.export_action)
        file.addAction(self.export_session_action)
        file.addSeparator()
        file.addAction(self._action('退出',self.close,'Ctrl+Q'))
        self.undo_action=self._action('撤销',self.undo,'Ctrl+Z')
        self.redo_action=self._action('重做',self.redo,'Ctrl+Y')
        self.addAction(self.undo_action); self.addAction(self.redo_action)
        view=self.menuBar().addMenu('视图(&V)')
        view.addAction(self._action('适合窗口',self.canvas.fit_image,'F'))
        view.addAction(self._action('原始大小 100%',self.canvas.actual_size,'Ctrl+1'))
        self.binary_action=QAction('ROI 与 Mask 校核',self)
        self.binary_action.setCheckable(True)
        self.binary_action.setShortcut('B')
        self.binary_action.toggled.connect(self._set_binary_view)
        view.addAction(self.binary_action)
        self._create_display_settings(view.addMenu('显示设置'))
        help_menu=self.menuBar().addMenu('帮助(&H)')
        help_menu.addAction(self._action('操作说明',self.show_help,'F1'))
        toolbar=QToolBar('绘制与编辑',self); toolbar.setMovable(False)
        toolbar.setToolButtonStyle(Qt.ToolButtonStyle.ToolButtonTextBesideIcon)
        toolbar.setIconSize(QSize(36,30))
        self.addToolBar(toolbar)
        self.modes={}
        group=QActionGroup(self); group.setExclusive(True)
        tools=[('roi','绘制 ROI','4',160), ('exclude','绘制 Mask','2',175),
               ('edit','编辑轮廓','3',170)]
        for (key,text,shortcut,width),icon in zip(tools, toolbar_icons()):
            action=self._action(text,lambda checked=False,k=key:self.change_mode(k),shortcut,True)
            action.setIcon(icon)
            group.addAction(action)
            toolbar.addAction(action)
            toolbar.widgetForAction(action).setFixedSize(width, 42)
            self.modes[key]=action
        self.modes['edit'].setChecked(True)
        toolbar.addSeparator()
        toolbar.addWidget(self._create_brightness_controls())

    def _create_layout(self):
        central=QSplitter(Qt.Orientation.Horizontal)
        central.setChildrenCollapsible(False)
        central.setHandleWidth(1)
        left=QWidget(); left_layout=QVBoxLayout(left); left_layout.setContentsMargins(0,0,0,0); left_layout.setSpacing(0)
        self.file_label=QLabel('尚未载入图像')
        self.file_label.setObjectName('imageFile')
        self.file_label.setMinimumHeight(30)
        self.file_label.setTextFormat(Qt.TextFormat.PlainText)
        left_layout.addWidget(self.file_label)
        left_layout.addWidget(self.canvas,1)
        central.addWidget(left)
        panel=QWidget()
        panel.setObjectName('inspector')
        panel.setMinimumWidth(306)
        panel.setMaximumWidth(410)
        layout=QVBoxLayout(panel)
        layout.setContentsMargins(12, 12, 12, 12)
        layout.setSpacing(9)
        body=QWidget()
        body.setObjectName('inspectorBody')
        sections=QVBoxLayout(body)
        sections.setContentsMargins(8, 6, 8, 6)
        sections.setSpacing(18)
        self._create_roi_section(self._inspector_section(sections, '分析 ROI'))
        self._create_polygon_section(self._inspector_section(sections, '排除多边形'))
        self._create_review_section(self._inspector_section(sections, 'ROI 与 Mask 校核'))
        sections.addStretch()

        scroll=QScrollArea()
        scroll.setObjectName('inspectorScroll')
        scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        scroll.setWidgetResizable(True)
        scroll.setWidget(body)
        layout.addWidget(scroll, 1)
        self.note=QLineEdit(); self.note.setPlaceholderText('适用序列 / 实验批次说明（可选）')
        self.note.setObjectName('sequenceNote')
        self.note.setAcceptDrops(False)
        self.note.editingFinished.connect(self._change_note); layout.addWidget(self.note)
        self.export_button=QPushButton('导出 MAT')
        self.export_button.setObjectName('export')
        self.export_button.setToolTip('导出分析 ROI 与遮罩（Ctrl+E）')
        self.export_button.clicked.connect(self.export); layout.addWidget(self.export_button)
        central.addWidget(panel); central.setStretchFactor(0,1); central.setStretchFactor(1,0)
        central.setSizes([1000, 380])
        self.setCentralWidget(central)
        self.position_label=QLabel('滚轮缩放 · 中键 / 空格拖动平移')
        self.statusBar().addPermanentWidget(self.position_label)
        self.statusBar().showMessage('按 4 框选分析区域，再按 2 绘制排除多边形。')

    @staticmethod
    def _inspector_section(sections, title):
        layout=QVBoxLayout()
        layout.setSpacing(9)
        heading=QLabel(title)
        heading.setObjectName('inspectorHeading')
        layout.addWidget(heading)
        rule=QFrame()
        rule.setObjectName('inspectorRule')
        rule.setFixedHeight(1)
        layout.addWidget(rule)
        sections.addLayout(layout)
        return layout

    def _create_roi_section(self, layout):
        grid=QGridLayout()
        grid.setHorizontalSpacing(10)
        grid.setVerticalSpacing(12)
        grid.setColumnMinimumWidth(0, 28)
        grid.setColumnMinimumWidth(2, 28)
        grid.setColumnStretch(1, 1)
        grid.setColumnStretch(3, 1)
        self.roi_fields=[]
        for index, (symbol, name) in enumerate((('X','左上角 X'), ('Y','左上角 Y'),
                                                ('W','宽度跨度'), ('H','高度跨度'))):
            field=QSpinBox()
            field.setRange(0, 0)
            field.setFixedHeight(41)
            field.setMaximumWidth(120)
            field.setAccessibleName(name)
            field.setKeyboardTracking(False)
            field.setToolTip('PIVlab 使用 1 基坐标，W 和 H 表示像素跨度。')
            field.valueChanged.connect(self._change_roi_fields)
            field.lineEdit().returnPressed.connect(self.canvas.setFocus)
            label=QLabel(symbol)
            label.setBuddy(field)
            row, column=divmod(index, 2)
            grid.addWidget(label, row, column*2)
            grid.addWidget(field, row, column*2+1)
            self.roi_fields.append(field)
        layout.addLayout(grid)
        footer=QHBoxLayout()
        self.roi_label=QLabel('全图（未设置 ROI）')
        self.roi_label.setObjectName('mutedLabel')
        footer.addWidget(self.roi_label, 1)
        self.clear_roi_button=QPushButton('清除 ROI')
        self.clear_roi_button.clicked.connect(self._clear_roi)
        footer.addWidget(self.clear_roi_button)
        layout.addLayout(footer)

    def _create_polygon_section(self, layout):
        self.region_list=QListWidget(); self.region_list.currentRowChanged.connect(self._select_polygon)
        self.region_list.setMinimumHeight(78)
        self.region_list.setMaximumHeight(124)
        swatch=QPixmap(12,12)
        swatch.fill(QColor('#b64f1d'))
        self.polygon_icon=QIcon(swatch)
        layout.addWidget(self.region_list)
        row=QHBoxLayout()
        self.close_polygon_button=QPushButton('闭合轮廓'); self.close_polygon_button.clicked.connect(self.canvas.finish_polygon); row.addWidget(self.close_polygon_button)
        self.delete_polygon_button=QPushButton('删除选定轮廓'); self.delete_polygon_button.clicked.connect(lambda:self.canvas.delete_selected(whole=True)); row.addWidget(self.delete_polygon_button)
        layout.addLayout(row)

    def _create_review_section(self, layout):
        legend=QGridLayout()
        legend.setVerticalSpacing(6)
        for column, (color, text) in enumerate((('#808080','ROI 外'), ('#000000','参与分析'),
                                                ('#ffffff','Mask 排除'))):
            chip=QFrame()
            chip.setFixedSize(28, 28)
            chip.setStyleSheet(f'background: {color}; border: 1px solid #77716a; border-radius: 4px;')
            legend.addWidget(chip, 0, column, Qt.AlignmentFlag.AlignHCenter)
            legend.addWidget(QLabel(text), 1, column, Qt.AlignmentFlag.AlignHCenter)
            legend.setColumnStretch(column, 1)
        layout.addLayout(legend)
        self.binary_check=QCheckBox('开启校核视图（B）')
        self.binary_check.setToolTip(REVIEW_LEGEND)
        self.binary_check.toggled.connect(self.binary_action.setChecked)
        layout.addWidget(self.binary_check)

    def _create_display_settings(self, menu):
        controls=QWidget(menu)
        controls.setObjectName('displaySettings')
        controls.setMinimumWidth(250)
        form=QFormLayout(controls)
        form.setContentsMargins(12, 9, 12, 9)
        self.overlay_check=QCheckBox('显示排除像素叠加'); self.overlay_check.setChecked(True)
        self.overlay_check.toggled.connect(lambda checked:self.canvas.set_overlay(visible=checked)); form.addRow(self.overlay_check)
        self.overlay_opacity=QSlider(Qt.Orientation.Horizontal); self.overlay_opacity.setRange(0,80); self.overlay_opacity.setValue(35)
        self.overlay_opacity.valueChanged.connect(lambda value:self.canvas.set_overlay(opacity=value/100)); form.addRow('叠加不透明度',self.overlay_opacity)
        action=QWidgetAction(menu)
        action.setDefaultWidget(controls)
        menu.addAction(action)

    def _create_brightness_controls(self):
        controls = QWidget()
        layout = QHBoxLayout(controls)
        layout.setContentsMargins(0, 0, 0, 0)
        label = QLabel('显示亮度')
        self.brightness = QSlider(Qt.Orientation.Horizontal)
        self.brightness.setRange(0, 100)
        self.brightness.setFixedWidth(120)
        self.brightness.setAccessibleName(label.text())
        self.brightness.setToolTip('向右提亮暗部，仅影响预览图像。')
        self.brightness.valueChanged.connect(self.canvas.set_brightness)
        label.setBuddy(self.brightness)
        self.restore_brightness_button = QPushButton('重置')
        self.restore_brightness_button.setToolTip('恢复原亮度')
        self.restore_brightness_button.clicked.connect(lambda: self.brightness.setValue(0))
        layout.addWidget(label)
        layout.addWidget(self.brightness)
        layout.addWidget(self.restore_brightness_button)
        return controls

    def _sync(self):
        self._syncing=True
        active=self.project is not None
        for a in (self.save_action,self.save_as_action,self.export_action,self.export_session_action):
            a.setEnabled(active)
        self.export_button.setEnabled(active)
        self.note.setEnabled(active)
        self._sync_display_controls()
        self.undo_action.setEnabled(self._index>0)
        self.redo_action.setEnabled(0<=self._index<len(self._history)-1)
        blockers=[QSignalBlocker(w) for w in (self.region_list,self.note)]
        self.region_list.clear()
        self._sync_roi_fields()
        if active:
            for i,p in enumerate(self.project.polygons):
                self.region_list.addItem(f'{i+1:02d}   排除区域   ·   {len(p.points)} 顶点')
                self.region_list.item(i).setIcon(self.polygon_icon)
            self.region_list.setCurrentRow(self.canvas.selected)
            self.note.setText(self.project.sequence_note)
            self.canvas.set_project(self.project)
        del blockers
        self._syncing=False
        self._title()

    def _sync_display_controls(self):
        active=self.project is not None
        editing=active and not self.canvas.binary_mode
        for action in self.modes.values(): action.setEnabled(editing)
        self.binary_action.setEnabled(active); self.binary_check.setEnabled(active)
        self.brightness.setEnabled(editing); self.restore_brightness_button.setEnabled(editing)
        self.overlay_check.setEnabled(editing); self.overlay_opacity.setEnabled(editing)
        self.clear_roi_button.setEnabled(editing and self.project.roi is not None)
        self.close_polygon_button.setEnabled(editing); self.delete_polygon_button.setEnabled(editing)
        for field in self.roi_fields:
            field.setEnabled(editing and min(self.project.width, self.project.height) > 1)

    def _sync_roi_fields(self):
        project=self.project
        if project is None or min(project.width, project.height) < 2:
            values=maximums=(0,0,0,0)
            status='尚未载入图像' if project is None else '全图分析'
        else:
            bbox=pivlab_roi(project)
            values=bbox or (1,1,project.width-1,project.height-1)
            x,y,_,_=values
            maximums=(project.width-1,project.height-1,project.width-x,project.height-y)
            status='当前矩形 ROI' if bbox else '全图（未设置 ROI）'
        for field, value, maximum in zip(self.roi_fields, values, maximums):
            with QSignalBlocker(field):
                field.setRange(1 if maximum else 0, maximum)
                field.setValue(value)
        self.roi_label.setText(status)

    def _change_roi_fields(self):
        project=self.project
        if self._syncing or project is None or self.canvas.binary_mode:
            return
        x,y,w,h=(field.value() for field in self.roi_fields)
        candidate=deepcopy(project)
        candidate.roi=(x-1,y-1,min(x+w,project.width)-1,min(y+h,project.height)-1)
        self.commit_project(candidate)

    def _commit_pending_roi(self):
        for field in self.roi_fields:
            if field.lineEdit().hasFocus():
                field.interpretText()
                break

    def _set_binary_view(self,enabled):
        self.canvas.set_binary_mode(enabled)
        blocker=QSignalBlocker(self.binary_check); self.binary_check.setChecked(enabled); del blocker
        self._sync_display_controls()
        self.canvas.setFocus()
        self.statusBar().showMessage('按 B 返回图像编辑。' if enabled else '已返回图像编辑。',6000)

    def _title(self):
        name=Path(self.project_path).name if self.project_path else '未命名工程'
        mark=' *' if self.is_dirty() else ''
        self.setWindowTitle(f'{name}{mark} — PIV 分析区域与遮罩编辑器 {__version__}')

    def is_dirty(self):
        return self.project is not None and self.project!=self.saved_state

    def _reset(self,project,base,validation=None,path=None,saved=False):
        self.project=deepcopy(project)
        self.base_image=base; self.validation_image=validation
        self._images={image.path:image for image in (base,validation) if image is not None}
        self.project_path=str(path) if path else None
        self.saved_state=deepcopy(project) if saved else None
        self._history=[deepcopy(project)]; self._index=0
        self.canvas.cancel_draft(); self.canvas.selected=-1; self.canvas.vertex=-1
        self.canvas.selected_vertices=[]; self.canvas.selected_edges=[]; self.canvas.edge=-1
        self.canvas.project=self.project
        self._frame_index=0
        self.canvas.set_image(base,fit=True)
        self._sync(); self.set_frame(0)
        self.brightness.setValue(0)
        self.binary_action.setChecked(False)
        self._sync_display_controls()
        QTimer.singleShot(0,self.canvas.fit_image)

    def load_base(self,path):
        self._apply_base_image(load_image(path))

    def _apply_base_image(self,image):
        h,w=image.gray.shape
        self._reset(Project(w,h,image.path),image)
        self.change_mode('roi')
        if image.notice:
            self.statusBar().showMessage(image.notice,15000)

    def load_validation(self,path):
        if self.project is None:
            raise ValueError('请先载入图像。')
        image=load_image(path)
        self._apply_validation_image(image)

    def _check_validation_image(self,image):
        if image.gray.shape!=(self.project.height,self.project.width):
            raise ValueError(f'验证图尺寸 {image.gray.shape[1]} × {image.gray.shape[0]} 与基准图不一致，不能直接复用。')

    def _apply_validation_image(self,image):
        self._check_validation_image(image)
        self.validation_image=image
        self._images[image.path]=image
        new=deepcopy(self.project); new.validation_path=image.path
        self.commit_project(new)
        self.set_frame(self._frame_index)
        self.statusBar().showMessage('验证图已载入。尺寸一致；仍需人工检查几何对齐。 '+image.notice,15000)

    def set_frame(self,index):
        image=self.validation_image if index==1 else self.base_image
        if image is None:
            return
        self._frame_index=index
        self.canvas.set_image(image)
        self.file_label.setText(f'{Path(image.path).name}    |    {image.gray.shape[1]} × {image.gray.shape[0]} px')
        self.file_label.setToolTip(image.path+('\n'+image.notice if image.notice else ''))

    def commit_project(self,project):
        validate_project(project)
        if project==self.project:
            return
        self.project=deepcopy(project)
        self._history=self._history[:self._index+1]+[deepcopy(project)]
        self._index+=1
        self._sync()

    def _restore(self,index):
        if not 0<=index<len(self._history):
            return
        self.canvas.cancel_draft()
        candidate=deepcopy(self._history[index])
        validation=self._images.get(candidate.validation_path)
        self.project=candidate; self._index=index
        self.validation_image=validation
        if validation is None:
            self.set_frame(0)
        else:
            self.set_frame(self._frame_index)
        self._sync()

    def undo(self):
        self._restore(self._index-1)

    def redo(self):
        self._restore(self._index+1)

    def select_row(self,row):
        blocker=QSignalBlocker(self.region_list); self.region_list.setCurrentRow(row); del blocker

    def _select_polygon(self,row):
        self.canvas.selected=row; self.canvas.vertex=-1
        self.canvas.selected_vertices=[]; self.canvas.selected_edges=[]; self.canvas.edge=-1
        self.canvas.viewport().update()

    @staticmethod
    def _dropped_path(event):
        mime=event.mimeData()
        if not mime.hasUrls() or len(mime.urls())!=1:
            return None
        url=mime.urls()[0]
        if not url.isLocalFile():
            return None
        path=Path(url.toLocalFile())
        if path.suffix.lower() not in ('.tif','.tiff','.png','.jpg','.jpeg','.bmp','.json') or not path.is_file():
            return None
        return str(path.resolve())

    def dragEnterEvent(self,event):
        if self._dropped_path(event) and event.possibleActions() & Qt.DropAction.CopyAction:
            event.setDropAction(Qt.DropAction.CopyAction)
            event.accept()
        else:
            event.ignore()

    def dragMoveEvent(self,event):
        self.dragEnterEvent(event)

    def eventFilter(self,watched,event):
        handlers={QEvent.Type.DragEnter:self.dragEnterEvent,QEvent.Type.DragMove:self.dragMoveEvent,QEvent.Type.Drop:self.dropEvent}
        if event.type() in handlers and watched in (self.canvas,self.canvas.viewport()):
            handlers[event.type()](event)
            return True
        return super().eventFilter(watched,event)

    def dropEvent(self,event):
        path=self._dropped_path(event)
        if path is None or not event.possibleActions() & Qt.DropAction.CopyAction:
            event.ignore(); return
        event.setDropAction(Qt.DropAction.CopyAction)
        event.ignore()
        try:
            if Path(path).suffix.lower()=='.json':
                prepared=self._prepare_project(path)
                if not self._may_leave(): return
                self._apply_opened_project(path,prepared)
            else:
                image=load_image(path)
                if self.project is not None and not self._may_leave(): return
                self._apply_base_image(image)
            event.accept()
        except (OSError,ValueError) as e:
            self._error(e)

    def change_mode(self,mode):
        if self.canvas.draft and mode!=self.canvas.mode and not self._settle_draft():
            self.modes[self.canvas.mode].setChecked(True); return
        self.canvas.set_mode(mode)
        self.modes[mode].setChecked(True)
        self.canvas.setFocus()
        if mode=='roi':
            self.statusBar().showMessage('在图像内拖出矩形分析区域。再次绘制可替换当前 ROI。',6000)
        elif mode=='exclude':
            self.statusBar().showMessage('逐点绘制排除多边形。跨越 ROI 边界的部分会裁切到分析范围。',6000)

    def _clear_roi(self):
        if self.project is not None and self.project.roi is not None:
            candidate=deepcopy(self.project)
            candidate.roi=None
            self.commit_project(candidate)

    def _change_safety(self,value):
        if self._syncing or self.project is None: return
        new=deepcopy(self.project); new.safety_px=value
        self.commit_project(new)

    def _change_note(self):
        if self._syncing or self.project is None: return
        new=deepcopy(self.project); new.sequence_note=self.note.text()
        self.commit_project(new)

    def _error(self,text):
        QMessageBox.warning(self,'操作未完成',str(text))

    def _settle_draft(self):
        if not self.canvas.draft:
            return True
        choice=QMessageBox.question(self,'轮廓尚未闭合','当前轮廓尚未闭合。\n是：闭合并继续；否：放弃轮廓；取消：返回编辑。',
            QMessageBox.StandardButton.Yes|QMessageBox.StandardButton.No|QMessageBox.StandardButton.Cancel,
            QMessageBox.StandardButton.Cancel)
        if choice==QMessageBox.StandardButton.Yes:
            return self.canvas.finish_polygon()
        if choice==QMessageBox.StandardButton.No:
            self.canvas.cancel_draft(); return True
        return False

    def _may_leave(self):
        self._commit_pending_roi()
        self._change_note()
        if not self._settle_draft():
            return False
        if not self.is_dirty():
            return True
        choice=QMessageBox.question(self,'保存工程','当前工程有未保存修改，是否保存？',
            QMessageBox.StandardButton.Save|QMessageBox.StandardButton.Discard|QMessageBox.StandardButton.Cancel,
            QMessageBox.StandardButton.Save)
        if choice==QMessageBox.StandardButton.Save:
            return self.save()
        return choice==QMessageBox.StandardButton.Discard

    def choose_base(self):
        path,_=QFileDialog.getOpenFileName(self,'选择图像','',IMAGE_FILTER)
        if path:
            try:
                image=load_image(path)
                if self._may_leave(): self._apply_base_image(image)
            except (OSError,ValueError) as e: self._error(e)

    def _find_image(self,path,label,size):
        if not Path(path).is_file():
            replacement,_=QFileDialog.getOpenFileName(self,f'{label}已丢失，请重新定位（取消则保留当前会话）','',IMAGE_FILTER)
            if not replacement:
                raise ValueError(f'未定位{label}，工程未打开。')
            path=replacement
        image=load_image(path)
        if (image.gray.shape[1],image.gray.shape[0])!=size:
            raise ValueError(f'{label}尺寸与工程不符，不能缩放或复用原顶点。')
        return image

    def open_from(self,path):
        self._apply_opened_project(path,self._prepare_project(path))

    def _prepare_project(self,path):
        project=load_project(path)
        size=(project.width,project.height)
        base=self._find_image(project.image_path,'图像',size)
        validation=None
        relocated=base.path!=project.image_path
        project.image_path=base.path
        return project,base,validation,relocated

    def _apply_opened_project(self,path,prepared):
        project,base,validation,relocated=prepared
        self._reset(project,base,validation,str(Path(path).resolve()),saved=not relocated)
        if relocated:
            self.statusBar().showMessage('已重新定位图片，请保存工程以记录新路径。',10000)

    def choose_project(self):
        path,_=QFileDialog.getOpenFileName(self,'打开遮罩工程','','JSON 工程 (*.json)')
        if path:
            try:
                prepared=self._prepare_project(path)
                if self._may_leave(): self._apply_opened_project(path,prepared)
            except (OSError,ValueError) as e: self._error(e)

    def save_to(self,path):
        self._commit_pending_roi()
        save_project(self.project,path)
        self.project_path=str(Path(path).resolve())
        self.saved_state=deepcopy(self.project)
        self._title()

    def save(self,checked=False,as_new=False):
        if self.project is None or not self._settle_draft(): return False
        self._change_note()
        path=self.project_path if not as_new else None
        if not path:
            path,_=QFileDialog.getSaveFileName(self,'保存可编辑工程',self.project_path or 'piv_mask_project.json','JSON 工程 (*.json)')
        if not path: return False
        if not str(path).lower().endswith('.json'): path+='.json'
        try:
            self.save_to(path)
            self.statusBar().showMessage('工程已保存；遮罩导出请使用右下方按钮。',6000)
            return True
        except (OSError,ValueError) as e:
            self._error(e); return False

    def export(self, checked=False, *, session=False):
        if self.project is None or not self._settle_draft(): return
        self._commit_pending_roi()
        self._change_note()
        mat_filter='MATLAB MAT 文件 (*.mat)'
        folder=Path(self.project.image_path).parent
        template=None
        if session:
            template,_=QFileDialog.getOpenFileName(self,'选择 PIVlab 会话模板',str(folder),mat_filter)
            if not template:
                return
        filename='roi_mask_session.mat' if session else 'roi_mask.mat'
        target,_=QFileDialog.getSaveFileName(self,'导出分析 ROI 与遮罩',str(folder/filename),mat_filter)
        if not target:
            return
        path=Path(target)
        if path.suffix.lower()!='.mat':
            path=path.with_name(path.name+'.mat')
            if path.exists() and QMessageBox.question(self,'覆盖已有文件',f'是否覆盖 {path.name}？',
                    QMessageBox.StandardButton.Yes|QMessageBox.StandardButton.No,QMessageBox.StandardButton.No)!=QMessageBox.StandardButton.Yes:
                return
        try:
            export_pivlab_mat(self.project,path,overwrite=path.exists(),session_template=template)
        except (OSError,ValueError) as e:
            self._error(e)
            return
        self.statusBar().showMessage(f'已导出分析 ROI 与遮罩：{path}',15000)
        instructions=('在 PIVlab 中用 Load session 打开会话副本。若模板已有结果，请在副本中重新运行 PIV 分析。' if session else
                      '在 PIVlab 中用 Load mask(s) 载入遮罩，再按右侧坐标设置分析 ROI。')
        QMessageBox.information(self,'导出完成',f'{path}\n\n{instructions}')

    def show_help(self):
        QMessageBox.information(self,'操作说明',
            '1. 打开图像，拖绘矩形分析 ROI。按 4 可重新选择分析范围。\n'
            '2. 按 2 绘制排除多边形。单击描点，右键 / Enter / 双击闭合。\n'
            '   只有分析 ROI 内的多边形覆盖像素会被遮罩。\n'
            '3. 按 3 编辑：拖点；拖边沿法向偏移，两端沿原来的邻边滑动；双击边插点。\n'
            '   Ctrl+单击多选顶点，固定点优先作基准；H 水平对齐，V 竖直对齐。\n'
            '   Ctrl+单击参考边和目标边。P 设为平行，C 将目标边移到参考直线上。\n'
            '   按 L 固定或解除选中顶点。选边时，L 作用于最后选中的边的两个端点。\n'
            '4. Delete 删除选中顶点（未选顶点时删除区域）。Ctrl+Z / Ctrl+Y 撤销/重做。\n'
            '5. 滚轮缩放；中键或空格加左键拖动平移；F 适合窗口。\n'
            '   光标旁显示原图像素位置；Shift 将描点/拖点约束为水平或竖直。\n'
            '6. 预览面板可开关遮罩或调整透明度；亮度滑块提亮暗部，按钮恢复原亮度。\n'
            f'   B 切换 ROI 与 Mask 校核。{REVIEW_LEGEND}。\n'
            '7. 右侧显示 PIVlab ROI 坐标，清除 ROI 可恢复全图分析。\n'
            '8. 保存 JSON 以便编辑，或导出包含分析 ROI 和遮罩的 MAT 文件。\n\n'
            '单图编辑，可拖入图像或 JSON 工程。\n'
            '所有几何以原始像素坐标保存；不会自动配准或修改原图。')

    def closeEvent(self,event):
        if self._may_leave():
            event.accept()
        else:
            event.ignore()
