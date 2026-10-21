#include "core/log.h"
#include "core/paths.h"
#include "gui/mainwindow.h"
#include "gui/theme.h"

#include <QApplication>
#include <QFont>
#include <QIcon>
#include <QMessageBox>

#include <windows.h>

#include <cstdlib>

int WINAPI wWinMain(HINSTANCE, HINSTANCE, LPWSTR, int)
{
    QApplication::setAttribute(Qt::AA_EnableHighDpiScaling);
    QApplication::setAttribute(Qt::AA_UseHighDpiPixmaps);

    int argc = __argc;
    char **argv = __argv;
    QApplication app(argc, argv);

    core::ensureAppDir();
    core::initLogging(QStringLiteral("gui"));
    core::logInfo(QStringLiteral("Causeway 启动"));

    app.setApplicationName(QStringLiteral("Causeway"));
    app.setApplicationDisplayName(QStringLiteral("Causeway"));
    app.setWindowIcon(QIcon(QStringLiteral(":/appicon.png")));
    app.setStyle(QStringLiteral("Fusion"));
    app.setStyleSheet(gui::qss());

    QFont font(QStringLiteral("Microsoft YaHei UI"));
    font.setPixelSize(13);
    app.setFont(font);

    HANDLE mutex = CreateMutexW(nullptr, FALSE, L"Local\\causeway-single-instance");
    if (mutex != nullptr && GetLastError() == ERROR_ALREADY_EXISTS) {
        QMessageBox::information(nullptr, QStringLiteral("已在运行"),
                                 QStringLiteral("Causeway 已经在一个窗口中运行，请使用已打开的窗口。"));
        CloseHandle(mutex);
        return 1;
    }

    int exitCode = 0;
    {
        gui::MainWindow window;
        window.show();
        exitCode = app.exec();
    }

    if (mutex != nullptr)
        CloseHandle(mutex);
    return exitCode;
}
