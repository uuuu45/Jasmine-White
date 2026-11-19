"""Light parchment theme for the desktop editor."""

from pathlib import Path

from PySide6.QtGui import QIcon, QPixmap


def editor_stylesheet() -> str:
    assets = Path(__file__).resolve().parent
    return STYLE.replace('@ASSETS@', assets.as_posix())


def toolbar_icons() -> tuple[QIcon, ...]:
    """Return the ROI, polygon, and cursor artwork from the selected mockup."""
    strip = QPixmap(str(Path(__file__).with_name('tool-icons.png')))
    return tuple(QIcon(strip.copy(index * 36, 0, 36, 30)) for index in range(3))


STYLE = '''
QMainWindow, QWidget {
    color: #292623;
    font-family: "Microsoft YaHei UI", "Segoe UI";
    font-size: 10pt;
}
QMainWindow, QMenuBar, QToolBar, QWidget#inspector, QWidget#inspectorBody, QLabel#imageFile {
    background-color: #e8e7e4;
    background-image: url("@ASSETS@/parchment.png");
    background-repeat: repeat;
}
QMenuBar { border-bottom: 1px solid #cfccc6; padding: 1px 6px; }
QMenuBar::item { background: transparent; padding: 6px 9px; }
QMenuBar::item:selected, QMenu::item:selected { background: #e1d5bb; color: #30271c; }
QMenu, QWidget#displaySettings { background: #eeece7; }
QMenu::item { padding: 5px 18px; }
QToolBar { spacing: 10px; border: 0; border-bottom: 1px solid #cbc8c1; padding: 8px 14px; }
QToolButton, QPushButton {
    background: #eceae6;
    border: 1px solid #c9c4bc;
    border-bottom-color: #b6aea2;
    border-radius: 5px;
    padding: 6px 11px;
}
QToolBar QToolButton { padding: 4px 22px; font-size: 12pt; font-weight: 600; }
QToolButton:hover, QPushButton:hover { background: #e9dfcd; border-color: #a8957c; }
QToolButton:pressed, QPushButton:pressed { background: #d6cab7; }
QToolButton:checked {
    background: #efb541;
    border: 1px solid #ce9a35;
    border-top-color: #f1c36a;
    border-bottom-color: #b8842e;
    color: #2b2114;
}
QPushButton#export {
    background: #b64f1d;
    color: white;
    border-color: #994218;
    border-top-color: #c16b43;
    border-bottom-color: #803511;
    font-size: 13pt;
    font-weight: 700;
    padding: 9px 14px;
}
QPushButton#export:hover { background: #a34417; }
QPushButton#export:pressed { background: #8e3b15; }
QToolButton:disabled, QPushButton:disabled, QPushButton#export:disabled {
    background: #e0ddd7; color: #766f66; border-color: #cac4bb;
}
QToolButton:focus, QPushButton:focus, QLineEdit#sequenceNote:focus, QListWidget:focus {
    border: 1px solid #70604a;
}
QLabel { background: transparent; }
QLabel#imageFile { color: #5d554b; padding-left: 12px; }
QLabel#inspectorHeading { font-size: 15pt; font-weight: 700; }
QLabel#mutedLabel { color: #665d52; }
QWidget#inspector { border-left: 1px solid #c8c4bd; }
QFrame#inspectorRule { background: #c8c4bd; border: none; }
QLineEdit#sequenceNote {
    background: #f5f4f1;
    border: 1px solid #c7c2ba;
    border-radius: 4px;
    padding: 4px 6px;
}
QSpinBox {
    background: #f5f4f1;
    border: 1px solid #bab5ac;
    border-radius: 6px;
    padding: 3px 29px 3px 9px;
    font-size: 12pt;
    font-weight: 600;
}
QSpinBox:focus { border-color: #857259; }
QSpinBox::up-button, QSpinBox::down-button {
    subcontrol-origin: border;
    width: 25px;
    height: 18px;
    margin-right: 1px;
    background: #e8e5df;
    border-left: 1px solid #d5cfc4;
}
QSpinBox::up-button {
    subcontrol-position: top right;
    margin-top: 1px;
    border-top-right-radius: 5px;
}
QSpinBox::down-button {
    subcontrol-position: bottom right;
    margin-bottom: 1px;
    border-top: 1px solid #d5cfc4;
    border-bottom-right-radius: 5px;
}
QSpinBox::up-button:hover, QSpinBox::down-button:hover { background: #dfd4c0; }
QSpinBox::up-arrow { image: url("@ASSETS@/spin-up.png"); width: 13px; height: 9px; }
QSpinBox::down-arrow { image: url("@ASSETS@/spin-down.png"); width: 13px; height: 9px; }
QListWidget { background: transparent; border: none; padding: 0; }
QListWidget::item { background: #efede8; border: 1px solid #d2cdc4; border-radius: 5px; padding: 7px; margin-bottom: 5px; }
QListWidget::item:selected { background: #e9d8b4; color: #362718; }
QScrollArea#inspectorScroll { background: transparent; border: 0; }
QSplitter::handle { background: #cbc7bf; }
QStatusBar { background: #dedbd5; color: #4c453d; }
'''
