"""Run the bundled original Qt editor in its own interactive process."""
import argparse
from pathlib import Path

from PySide6.QtGui import QAction
from PySide6.QtWidgets import QApplication, QMessageBox, QPushButton

from src.tecplot.task_store import read_json
from .desktop_bridge import publish_project
from .mask_pro.window import MainWindow


class WorkflowWindow(MainWindow):
    def __init__(self, session):
        self.session = Path(session).resolve()
        super().__init__()
        self.apply_button = QPushButton('应用到工作站')
        self.apply_button.setObjectName('export')
        self.apply_button.setStyleSheet('''
            QPushButton { background: #cb641d; color: #ffffff; border: 1px solid #a94b13;
                border-radius: 5px; font-size: 13pt; font-weight: 700; padding: 10px 14px; }
            QPushButton:hover { background: #df7628; }
            QPushButton:pressed { background: #ad4e15; }
            QPushButton:disabled { background: #edc299; color: #795332; border-color: #d6a578; }
        ''')
        self.apply_button.setToolTip('生成 MAT 与 JSON 并交回工作站（Ctrl+Enter）')
        self.export_button.parentWidget().layout().addWidget(self.apply_button)
        self.apply_button.clicked.connect(self.apply_to_workstation)
        action = QAction('应用到工作站', self)
        action.setShortcut('Ctrl+Return')
        action.triggered.connect(self.apply_to_workstation)
        self.addAction(action)
        self.export_button.hide()
        self.note.hide()
        self.close_polygon_button.setText('闭合蒙版')
        self.delete_polygon_button.setText('删除蒙版')
        self.region_list.setMinimumHeight(120)
        self.region_list.setMaximumHeight(180)
        self.region_list.setStyleSheet('''
            QListWidget { background: #f6f4ef; border: 1px solid #b9b1a5;
                border-radius: 5px; padding: 5px; }
            QListWidget:focus { border-color: #947548; }
        ''')
        self.export_action.setVisible(False)
        self.export_action.setEnabled(False)
        self.export_session_action.setVisible(False)
        self._sync()

    def _create_review_section(self, layout):
        from PySide6.QtWidgets import QCheckBox
        self.binary_check = QCheckBox()
        self.binary_check.hide()
        self.binary_check.toggled.connect(self.binary_action.setChecked)

    def _inspector_section(self, sections, title):
        if title == 'ROI 与 Mask 校核':
            from PySide6.QtWidgets import QVBoxLayout
            return QVBoxLayout()
        title = {'分析 ROI': 'ROI设置', '排除多边形': '蒙版设置'}.get(title, title)
        return super()._inspector_section(sections, title)

    def _sync(self):
        super()._sync()
        self.export_action.setEnabled(False)
        self.export_session_action.setEnabled(False)
        if hasattr(self, 'apply_button'): self.apply_button.setEnabled(self.project is not None)

    def save_to(self, path):
        path = Path(path).resolve()
        # A JSON paired with an applied MAT is a frozen snapshot, including when reopened.
        if path.is_relative_to(self.session.parent) and 'geometry' in path.relative_to(self.session.parent).parts:
            path = self.session / 'draft' / 'piv_mask_project.json'
        super().save_to(path)

    def apply_to_workstation(self):
        if self.project is None or not self._settle_draft(): return None
        self._commit_pending_roi()
        self._change_note()
        try:
            self.save_to(self.session / 'draft' / 'piv_mask_project.json')
            result = publish_project(self.project, self.session)
        except (OSError, ValueError) as exc:
            self._error(str(exc))
            return None
        self.statusBar().showMessage('已生成工作流 MAT，工作站将读取结果；可回网页预览或继续编辑。', 15000)
        return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--session', type=Path, required=True)
    args = parser.parse_args()
    request = read_json(args.session / 'request.json')
    app = QApplication([])
    app.setStyle('Fusion')
    app.setApplicationName('Mask Pro · 工作站桌面扩展')
    window = WorkflowWindow(args.session)
    window.show()
    try:
        if request.get('image'): window.load_base(request['image'])
        elif request.get('project'): window.open_from(request['project'])
    except (OSError, ValueError) as exc:
        QMessageBox.warning(window, '文件未打开', str(exc))
    return app.exec()


if __name__ == '__main__': raise SystemExit(main())
