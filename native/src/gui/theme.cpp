#include "gui/theme.h"

namespace gui {

const char *background()
{
    return "#1b1c1f";
}

const char *panel()
{
    return "#232529";
}

const char *textColor()
{
    return "#d7dae0";
}

const char *mutedColor()
{
    return "#8b929c";
}

const char *accentColor()
{
    return "#4c8dff";
}

const char *dangerColor()
{
    return "#e05561";
}

const char *terminalBackground()
{
    return "#101114";
}

const char *terminalForeground()
{
    return "#d4d4d4";
}

QString qss()
{
    return QStringLiteral(R"QSS(
* {
    font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif;
    font-size: 12px;
}
QMainWindow, QDialog { background: #1b1c1f; color: #d7dae0; }
QLabel { color: #d7dae0; background: transparent; }
QLabel#muted { color: #8b929c; }
QLabel#title { font-size: 14px; font-weight: 600; }
QLabel#hostName { font-size: 13px; font-weight: 600; color: #e6e9ee; }

QLineEdit, QComboBox, QSpinBox, QPlainTextEdit, QTextEdit {
    background: #26282d;
    color: #e2e5ea;
    border: 1px solid #383b42;
    border-radius: 6px;
    padding: 5px 8px;
    selection-background-color: #3b6fd4;
    selection-color: #ffffff;
}
QLineEdit:focus, QComboBox:focus, QSpinBox:focus, QPlainTextEdit:focus {
    border-color: #4c8dff;
}
QLineEdit:disabled, QComboBox:disabled, QSpinBox:disabled {
    color: #6c727b;
    background: #202226;
}
QComboBox { padding-right: 20px; }
QComboBox QAbstractItemView {
    background: #26282d;
    border: 1px solid #383b42;
    selection-background-color: #2f3a4d;
    outline: none;
}
QSpinBox { padding-right: 8px; }
QSpinBox::up-button, QSpinBox::down-button {
    width: 0px;
    border: none;
    padding: 0px;
}
QSpinBox::up-arrow, QSpinBox::down-arrow { image: none; width: 0px; height: 0px; }
QPlainTextEdit, QTextEdit {
    font-family: Consolas, "Cascadia Mono", monospace;
    font-size: 12px;
}

QPushButton {
    background: #2c2f35;
    color: #dfe3e9;
    border: 1px solid #3b3f47;
    border-radius: 6px;
    padding: 6px 14px;
}
QPushButton:hover { background: #343841; }
QPushButton:pressed { background: #2a2d33; }
QPushButton:disabled { color: #6c727b; background: #232529; border-color: #2e3138; }
QPushButton#primary { background: #3b6fd4; border-color: #4c7fe0; color: #ffffff; }
QPushButton#primary:hover { background: #4680e6; }
QPushButton#primary:disabled { background: #2a3a55; color: #7f8ea8; border-color: #324a6b; }
QPushButton#danger { color: #ef9098; border-color: #5a3237; }
QPushButton#danger:hover { background: #3a2429; }

QListWidget {
    background: transparent;
    border: none;
    outline: none;
}
QListWidget::item {
    border-radius: 6px;
    padding: 2px;
    margin: 1px 0px;
}
QListWidget::item:hover { background: #282b31; }
QListWidget::item:selected { background: #2f3a4d; }

QTabWidget::pane {
    border: 1px solid #2e3138;
    border-radius: 8px;
    background: #202226;
    top: -1px;
}
QTabBar::tab {
    background: transparent;
    color: #8b929c;
    padding: 8px 16px;
    border: none;
    border-bottom: 2px solid transparent;
}
QTabBar::tab:hover { color: #c9ced6; }
QTabBar::tab:selected { color: #e6e9ee; border-bottom: 2px solid #4c8dff; }

QTableWidget {
    background: #202226;
    alternate-background-color: #24262b;
    color: #d7dae0;
    border: 1px solid #2e3138;
    border-radius: 6px;
    gridline-color: #2a2d33;
    outline: none;
}
QTableWidget::item:selected { background: #2f3a4d; }
QHeaderView::section {
    background: #26282d;
    color: #9aa1ac;
    border: none;
    border-bottom: 1px solid #2e3138;
    padding: 6px;
}

QStatusBar { background: #1b1c1f; color: #8b929c; border-top: 1px solid #2a2c31; }
QStatusBar::item { border: none; }

QSplitter::handle { background: #24262a; }
QSplitter::handle:horizontal { width: 2px; }

QScrollBar:vertical, QScrollBar:horizontal { background: transparent; width: 10px; height: 10px; margin: 0; }
QScrollBar::handle:vertical, QScrollBar::handle:horizontal {
    background: #3a3e46;
    border-radius: 5px;
    min-height: 24px;
    min-width: 24px;
}
QScrollBar::handle:hover { background: #4a4f59; }
QScrollBar::add-line, QScrollBar::sub-line { height: 0; width: 0; }
QScrollBar::add-page, QScrollBar::sub-page { background: transparent; }

QGroupBox {
    border: 1px solid #2e3138;
    border-radius: 8px;
    margin-top: 12px;
    padding: 12px 10px 10px 10px;
    font-weight: 600;
    color: #cfd4db;
}
QGroupBox::title { subcontrol-origin: margin; left: 10px; padding: 0 4px; }

QCheckBox { color: #cfd4db; spacing: 6px; }
QCheckBox::indicator { width: 14px; height: 14px; border-radius: 3px; border: 1px solid #4a4e57; background: #26282d; }
QCheckBox::indicator:checked { background: #4c8dff; border-color: #4c8dff; }

QToolTip {
    background: #26282d;
    color: #e2e5ea;
    border: 1px solid #3b3f47;
    padding: 4px;
}
QMessageBox { background: #202226; }
)QSS");
}

} // namespace gui
