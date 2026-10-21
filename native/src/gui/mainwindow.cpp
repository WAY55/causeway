#include "gui/mainwindow.h"

#include "core/log.h"
#include "core/paths.h"
#include "core/store.h"
#include "gui/confirmdialog.h"
#include "gui/hostdialog.h"
#include "gui/hostlist.h"
#include "gui/panels.h"
#include "gui/theme.h"
#include "mcp/confirm.h"
#include "mcp/tools.h"

#include <QApplication>
#include <QDateTime>
#include <QGuiApplication>
#include <QJsonDocument>
#include <QLabel>
#include <QMessageBox>
#include <QMetaObject>
#include <QScreen>
#include <QSplitter>
#include <QCloseEvent>
#include <QSettings>
#include <QShortcut>
#include <QStatusBar>
#include <QTabWidget>
#include <QThread>

#include <algorithm>

#include <windows.h>
#include <dwmapi.h>

namespace gui {

MainWindow::MainWindow(QWidget *parent)
    : QMainWindow(parent),
      store_(std::make_shared<core::HostStore>()),
      service_(std::make_shared<ssh::SshService>(store_))
{
    setWindowTitle(QStringLiteral("Causeway"));
    resize(1180, 760);

    QSettings windowSettings(QStringLiteral("Causeway"), QStringLiteral("Causeway"));
    const QByteArray savedGeometry = windowSettings.value(QStringLiteral("geometry")).toByteArray();
    if (!savedGeometry.isEmpty())
        restoreGeometry(savedGeometry);

    BOOL darkTitleBar = TRUE;
    const HWND windowHandle = reinterpret_cast<HWND>(winId());
    if (FAILED(DwmSetWindowAttribute(windowHandle, 20, &darkTitleBar, sizeof(darkTitleBar))))
        DwmSetWindowAttribute(windowHandle, 19, &darkTitleBar, sizeof(darkTitleBar));

    buildUi();
    wireSignals();
    hosts_->refresh();

    const core::Settings settings = core::Settings::ensureToken();
    settings_->load(settings);
    service_->applySettings(settings);
    applyMcpSettings(settings);

    confirmLabel_->setText(QStringLiteral("确认服务：窗口内"));
    settings_->setConfirmStatus(QStringLiteral("运行中 · 窗口内直接确认"));

    mcp::setConfirmer([this](const QString &action, const QJsonObject &detail, int timeoutSeconds) {
        mcp::Decision decision;
        decision.origin = QStringLiteral("user");
        const QString detailJson =
            QString::fromUtf8(QJsonDocument(detail).toJson(QJsonDocument::Compact));
        QString response;
        if (QThread::currentThread() == thread()) {
            response = confirmOperation(action, detailJson, timeoutSeconds);
        } else {
            const bool invoked = QMetaObject::invokeMethod(
                this, "confirmOperation", Qt::BlockingQueuedConnection, Q_RETURN_ARG(QString, response),
                Q_ARG(QString, action), Q_ARG(QString, detailJson), Q_ARG(int, timeoutSeconds));
            if (!invoked) {
                decision.reason = QStringLiteral("无法在窗口内弹出确认框");
                return decision;
            }
        }
        const QJsonObject result = QJsonDocument::fromJson(response.toUtf8()).object();
        decision.allow = result.value(QStringLiteral("allow")).toBool();
        decision.reason = result.value(QStringLiteral("reason")).toString();
        return decision;
    });
}

MainWindow::~MainWindow()
{
    mcp::setConfirmer(nullptr);
    shutdown();
}

void MainWindow::ensureVisibleOnScreen()
{
    const QRect frame = frameGeometry();
    const QScreen *screen = QGuiApplication::screenAt(frame.center());
    if (!screen)
        screen = QGuiApplication::primaryScreen();
    if (!screen)
        return;
    const QRect available = screen->availableGeometry();
    const QRect visiblePart = available.intersected(frame);
    const qint64 required = static_cast<qint64>(frame.width()) * frame.height() / 2;
    if (static_cast<qint64>(visiblePart.width()) * visiblePart.height() >= required)
        return;
    QRect target = geometry();
    target.setWidth(std::min(target.width(), available.width()));
    target.setHeight(std::min(target.height(), available.height()));
    target.moveCenter(available.center());
    setGeometry(target);
    core::logInfo(QStringLiteral("窗口位置越界，已重置到主屏中心"));
}

void MainWindow::buildUi()
{
    auto *splitter = new QSplitter(Qt::Horizontal);
    hosts_ = new HostListPanel(store_);
    splitter->addWidget(hosts_);

    tabs_ = new QTabWidget();
    terminal_ = new TerminalPanel(service_);
    command_ = new CommandPanel(service_);
    sftp_ = new SftpPanel(service_);
    tunnels_ = new TunnelPanel(service_);
    settings_ = new SettingsPanel();
    tabs_->addTab(terminal_, QStringLiteral("终端"));
    tabs_->addTab(command_, QStringLiteral("命令"));
    tabs_->addTab(sftp_, QStringLiteral("SFTP"));
    tabs_->addTab(tunnels_, QStringLiteral("隧道"));
    tabs_->addTab(settings_, QStringLiteral("设置"));
    splitter->addWidget(tabs_);
    splitter->setStretchFactor(0, 0);
    splitter->setStretchFactor(1, 1);
    splitter->setSizes({280, 900});
    setCentralWidget(splitter);

    targetLabel_ = new QLabel(QStringLiteral("当前主机：未选择"));
    statusLabel_ = new QLabel(QStringLiteral("未连接"));
    mcpLabel_ = new QLabel(QStringLiteral("MCP：未开放"));
    confirmLabel_ = new QLabel(QStringLiteral("确认服务：未启动"));
    statusBar()->addWidget(targetLabel_, 1);
    statusBar()->addPermanentWidget(statusLabel_);
    statusBar()->addPermanentWidget(mcpLabel_);
    statusBar()->addPermanentWidget(confirmLabel_);

    for (int index = 1; index <= 5; ++index) {
        auto *shortcut = new QShortcut(QKeySequence(QStringLiteral("Ctrl+%1").arg(index)), this);
        connect(shortcut, &QShortcut::activated, this, [this, index] {
            tabs_->setCurrentIndex(index - 1);
        });
    }
}

void MainWindow::wireSignals()
{
    connect(hosts_, &HostListPanel::hostSelected, this, &MainWindow::onHostSelected);
    connect(hosts_, &HostListPanel::connectRequested, this, &MainWindow::connectSelected);
    connect(hosts_, &HostListPanel::disconnectRequested, this, &MainWindow::disconnectSelected);
    connect(hosts_, &HostListPanel::newRequested, this, &MainWindow::newHost);
    connect(hosts_, &HostListPanel::editRequested, this, &MainWindow::editHost);
    connect(hosts_, &HostListPanel::deleteRequested, this, &MainWindow::deleteHost);
    connect(terminal_, &TerminalPanel::connectionChanged, this, &MainWindow::onConnectionChanged);
    connect(settings_, &SettingsPanel::settingsSaved, this, &MainWindow::onSettingsSaved);
    connect(tabs_, &QTabWidget::currentChanged, this, &MainWindow::handleTabChanged);
}

void MainWindow::applyMcpSettings(const core::Settings &settings)
{
    const QString key = QStringLiteral("%1|%2").arg(settings.mcpPort).arg(settings.mcpToken);
    if (mcpServer_ && (!settings.mcpEnabled || mcpKey_ != key)) {
        mcpServer_->stop();
        mcpServer_.reset();
        mcpKey_.clear();
        mcp::clearRuntime();
    }

    QString error;
    if (settings.mcpEnabled && !mcpServer_) {
        auto toolbox = std::make_shared<mcp::ToolBox>(store_, service_);
        auto server = std::make_unique<mcp::McpHttpServer>(toolbox, settings.mcpToken, settings.mcpPort);
        bool started = false;
        try {
            server->start();
            started = true;
        } catch (const std::exception &exception) {
            error = QString::fromUtf8(exception.what());
            core::logError(QStringLiteral("MCP 服务启动失败: %1").arg(error));
        }
        if (started) {
            mcpServer_ = std::move(server);
            mcpKey_ = key;
            mcp::writeRuntime(mcpServer_->port(), settings.mcpToken);
            core::logInfo(QStringLiteral("MCP 服务已开放: %1").arg(mcpServer_->url()));
        }
    }

    if (mcpServer_) {
        settings_->setMcpStatus(QStringLiteral("运行中 · %1").arg(mcpServer_->url()));
        mcpLabel_->setText(QStringLiteral("MCP：%1").arg(mcpServer_->url()));
    } else if (!error.isEmpty()) {
        settings_->setMcpStatus(QStringLiteral("启动失败：%1").arg(error));
        mcpLabel_->setText(QStringLiteral("MCP：启动失败"));
        QMessageBox::warning(this, QStringLiteral("MCP 服务启动失败"), error);
    } else {
        settings_->setMcpStatus(QStringLiteral("未开放（opencode 无法连接）"));
        mcpLabel_->setText(QStringLiteral("MCP：未开放"));
    }
}

void MainWindow::showEvent(QShowEvent *event)
{
    QMainWindow::showEvent(event);
    if (!geometryChecked_) {
        geometryChecked_ = true;
        ensureVisibleOnScreen();
    }
    BOOL darkTitleBar = TRUE;
    const HWND windowHandle = reinterpret_cast<HWND>(winId());
    HRESULT darkResult = DwmSetWindowAttribute(windowHandle, 20, &darkTitleBar, sizeof(darkTitleBar));
    if (FAILED(darkResult))
        darkResult = DwmSetWindowAttribute(windowHandle, 19, &darkTitleBar, sizeof(darkTitleBar));
    core::logInfo(QStringLiteral("dwm dark title bar hr=0x%1")
                      .arg(static_cast<quint32>(darkResult), 8, 16, QLatin1Char('0')));
}

void MainWindow::closeEvent(QCloseEvent *event)
{
    QSettings windowSettings(QStringLiteral("Causeway"), QStringLiteral("Causeway"));
    windowSettings.setValue(QStringLiteral("geometry"), saveGeometry());
    QMainWindow::closeEvent(event);
}

void MainWindow::shutdown()
{
    if (mcpServer_) {
        mcpServer_->stop();
        mcpServer_.reset();
        mcp::clearRuntime();
    }
    if (terminal_)
        terminal_->closeSession();
    if (service_)
        service_->closeAll();
}

void MainWindow::onHostSelected(const QString &hostId)
{
    if (hostId.isEmpty()) {
        currentHost_.reset();
    } else {
        try {
            currentHost_ = store_->get(hostId);
        } catch (const std::exception &) {
            currentHost_.reset();
        }
    }

    terminal_->setTargetHost(currentHost_);
    command_->setHost(currentHost_);
    sftp_->setHost(currentHost_);
    tunnels_->setHost(currentHost_);
    targetLabel_->setText(currentHost_.has_value()
                              ? QStringLiteral("当前主机：%1  ·  %2")
                                    .arg(currentHost_->display(), currentHost_->endpoint())
                              : QStringLiteral("当前主机：未选择"));
}

void MainWindow::onConnectionChanged(bool connected, const QString &hostId, const QString &hostName)
{
    if (connected) {
        hosts_->setConnectedHost(hostId);
        statusLabel_->setText(QStringLiteral("已连接：%1").arg(hostName));
    } else {
        hosts_->setConnectedHost(QString());
        statusLabel_->setText(QStringLiteral("未连接"));
    }
}

void MainWindow::onSettingsSaved(const core::Settings &settings)
{
    service_->applySettings(settings);
    applyMcpSettings(settings);
}

void MainWindow::connectSelected()
{
    const std::optional<core::Host> host = hosts_->currentHost();
    if (!host.has_value()) {
        QMessageBox::information(this, QStringLiteral("未选择主机"),
                                 QStringLiteral("请先在左侧选择一台主机。"));
        return;
    }
    onHostSelected(host->id);
    tabs_->setCurrentWidget(terminal_);
    terminal_->connectHost();
}

void MainWindow::disconnectSelected()
{
    terminal_->disconnectHost();
}

void MainWindow::newHost()
{
    HostDialog dialog(service_, std::nullopt, this);
    if (dialog.exec() != QDialog::Accepted)
        return;
    const std::optional<core::Host> host = dialog.host();
    if (!host.has_value())
        return;
    try {
        store_->add(host.value());
    } catch (const std::exception &error) {
        QMessageBox::critical(this, QStringLiteral("保存失败"), QString::fromUtf8(error.what()));
        return;
    }
    hosts_->refresh(host->id);
    onHostSelected(hosts_->currentHostId());
}

void MainWindow::editHost()
{
    const std::optional<core::Host> host = hosts_->currentHost();
    if (!host.has_value())
        return;
    HostDialog dialog(service_, host, this);
    if (dialog.exec() != QDialog::Accepted)
        return;
    const std::optional<core::Host> updated = dialog.host();
    if (!updated.has_value())
        return;
    try {
        store_->update(updated.value());
    } catch (const std::exception &error) {
        QMessageBox::critical(this, QStringLiteral("保存失败"), QString::fromUtf8(error.what()));
        return;
    }
    hosts_->refresh(updated->id);
    onHostSelected(hosts_->currentHostId());
}

void MainWindow::deleteHost()
{
    const std::optional<core::Host> host = hosts_->currentHost();
    if (!host.has_value())
        return;
    const auto answer = QMessageBox::question(
        this, QStringLiteral("删除主机"),
        QStringLiteral("确定删除「%1」（%2）？\n该操作不可恢复。").arg(host->display(), host->endpoint()),
        QMessageBox::Yes | QMessageBox::No, QMessageBox::No);
    if (answer != QMessageBox::Yes)
        return;

    try {
        store_->remove(host->id);
    } catch (const std::exception &error) {
        QMessageBox::critical(this, QStringLiteral("删除失败"), QString::fromUtf8(error.what()));
        return;
    }
    if (terminal_->connectedHostId() == host->id)
        terminal_->disconnectHost();
    hosts_->refresh();
    onHostSelected(hosts_->currentHostId());
}

void MainWindow::handleTabChanged(int index)
{
    QWidget *widget = tabs_->widget(index);
    if (widget == sftp_)
        sftp_->ensureLoaded();
    else if (widget == tunnels_)
        tunnels_->refresh();
}

QString MainWindow::confirmOperation(const QString &action, const QString &detailJson,
                                     int timeoutSeconds)
{
    const QJsonObject detail = QJsonDocument::fromJson(detailJson.toUtf8()).object();
    ConfirmDialog dialog(action, detail, timeoutSeconds, this);
    const bool accepted = dialog.exec() == QDialog::Accepted && dialog.approved();

    QJsonObject result;
    result.insert(QStringLiteral("allow"), accepted);
    result.insert(QStringLiteral("reason"),
                  accepted ? QStringLiteral("用户已确认") : QStringLiteral("用户拒绝该操作"));
    return QString::fromUtf8(QJsonDocument(result).toJson(QJsonDocument::Compact));
}

} // namespace gui
