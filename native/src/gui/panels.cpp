#include "gui/panels.h"

#include "core/paths.h"
#include "core/store.h"
#include "gui/async.h"
#include "gui/shellworker.h"
#include "gui/terminalview.h"

#include <QAbstractItemView>
#include <QApplication>
#include <QCheckBox>
#include <QClipboard>
#include <QComboBox>
#include <QDesktopServices>
#include <QDir>
#include <QFileDialog>
#include <QFileInfo>
#include <QFormLayout>
#include <QGroupBox>
#include <QHBoxLayout>
#include <QHeaderView>
#include <QInputDialog>
#include <QJsonDocument>
#include <QLabel>
#include <QLineEdit>
#include <QMessageBox>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QSpinBox>
#include <QTableWidget>
#include <QUrl>
#include <QVBoxLayout>

#include <algorithm>

namespace gui {

namespace {

QString joinPath(const QString &base, const QString &name)
{
    if (base.isEmpty() || base == QLatin1String("."))
        return name;
    if (base.endsWith(QLatin1Char('/')))
        return base + name;
    return base + QLatin1Char('/') + name;
}

} // namespace

QString formatSize(double bytes)
{
    if (bytes < 1024)
        return QString::number(static_cast<qint64>(bytes)) + QStringLiteral(" B");
    if (bytes < 1024 * 1024)
        return QString::number(bytes / 1024.0, 'f', 1) + QStringLiteral(" KB");
    if (bytes < 1024.0 * 1024.0 * 1024.0)
        return QString::number(bytes / (1024.0 * 1024.0), 'f', 1) + QStringLiteral(" MB");
    return QString::number(bytes / (1024.0 * 1024.0 * 1024.0), 'f', 2) + QStringLiteral(" GB");
}

// ---------------------------------------------------------------- TerminalPanel
TerminalPanel::TerminalPanel(std::shared_ptr<ssh::SshService> service, QWidget *parent)
    : QWidget(parent), service_(std::move(service))
{
    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(12, 12, 12, 12);
    layout->setSpacing(10);

    auto *toolbar = new QHBoxLayout();
    toolbar->setSpacing(8);
    hostLabel_ = new QLineEdit();
    hostLabel_->setReadOnly(true);
    hostLabel_->setText(QStringLiteral("未选择主机"));
    connectButton_ = new QPushButton(QStringLiteral("连接"));
    connectButton_->setObjectName(QStringLiteral("primary"));
    disconnectButton_ = new QPushButton(QStringLiteral("断开"));
    statusLabel_ = new QLabel(QStringLiteral("未连接"));
    statusLabel_->setObjectName(QStringLiteral("muted"));
    toolbar->addWidget(hostLabel_, 1);
    toolbar->addWidget(connectButton_);
    toolbar->addWidget(disconnectButton_);
    toolbar->addWidget(statusLabel_);
    layout->addLayout(toolbar);

    view_ = new TerminalView();
    layout->addWidget(view_, 1);

    worker_ = new ShellWorker(this);
    connect(connectButton_, &QPushButton::clicked, this, &TerminalPanel::connectHost);
    connect(disconnectButton_, &QPushButton::clicked, this, &TerminalPanel::disconnectHost);
    connect(view_, &TerminalView::dataInput, this,
            [this](const QByteArray &payload) { worker_->send(payload); });
    connect(view_, &TerminalView::resized, this,
            [this](int cols, int rows) { worker_->resize(cols, rows); });
    connect(worker_, &ShellWorker::opened, this, &TerminalPanel::handleOpened);
    connect(worker_, &ShellWorker::failed, this, &TerminalPanel::handleFailed);
    connect(worker_, &ShellWorker::dataReceived, this,
            [this](const QByteArray &chunk) { view_->feed(chunk); });
    connect(worker_, &ShellWorker::closedSignal, this, &TerminalPanel::handleClosed);

    syncButtons();
}

TerminalPanel::~TerminalPanel()
{
    if (worker_)
        worker_->close();
}

void TerminalPanel::setTargetHost(const std::optional<core::Host> &host)
{
    const bool wasConnectedToIt = host_.has_value() && connectedHostId_ == host_->id;
    const bool switchingAway = !host.has_value() || !host_.has_value() || host->id != host_->id;
    if (wasConnectedToIt && switchingAway)
        disconnectHost();

    host_ = host;
    hostLabel_->setText(host ? QStringLiteral("%1  ·  %2").arg(host->display(), host->endpoint())
                             : QStringLiteral("未选择主机"));
    syncButtons();
}

bool TerminalPanel::isConnected() const
{
    return !connectedHostId_.isEmpty();
}

QString TerminalPanel::connectedHostId() const
{
    return connectedHostId_;
}

void TerminalPanel::connectHost()
{
    if (!host_) {
        QMessageBox::information(this, QStringLiteral("未选择主机"),
                                 QStringLiteral("请先在左侧选择一台主机。"));
        return;
    }
    if (connecting_)
        return;
    connecting_ = true;
    statusLabel_->setText(QStringLiteral("正在连接…"));
    view_->setConnected(false, QStringLiteral("正在连接…"));
    syncButtons();
    const QSize grid = view_->gridSize();
    worker_->open(service_, host_->id, grid.width(), grid.height());
}

void TerminalPanel::disconnectHost()
{
    connecting_ = false;
    worker_->close();
    const bool hadConnection = !connectedHostId_.isEmpty();
    connectedHostId_.clear();
    connectedHostName_.clear();
    view_->setConnected(false, QStringLiteral("已断开"));
    statusLabel_->setText(QStringLiteral("未连接"));
    syncButtons();
    if (hadConnection)
        emit connectionChanged(false, QString(), QString());
}

void TerminalPanel::closeSession()
{
    disconnectHost();
}

void TerminalPanel::handleOpened()
{
    connecting_ = false;
    view_->resetScreen();
    view_->setConnected(true, QString());
    connectedHostId_ = host_ ? host_->id : QString();
    connectedHostName_ = host_ ? host_->display() : QString();
    statusLabel_->setText(QStringLiteral("已连接"));
    syncButtons();
    emit connectionChanged(true, connectedHostId_, connectedHostName_);
}

void TerminalPanel::handleFailed(const QString &message)
{
    connecting_ = false;
    connectedHostId_.clear();
    connectedHostName_.clear();
    view_->setConnected(false, QStringLiteral("连接失败"));
    statusLabel_->setText(QStringLiteral("连接失败"));
    syncButtons();
    QMessageBox::critical(this, QStringLiteral("连接失败"), message);
    emit connectionChanged(false, QString(), QString());
}

void TerminalPanel::handleClosed()
{
    if (connectedHostId_.isEmpty() && !connecting_)
        return;
    connectedHostId_.clear();
    connectedHostName_.clear();
    connecting_ = false;
    view_->setConnected(false, QStringLiteral("连接已断开"));
    statusLabel_->setText(QStringLiteral("连接已断开"));
    syncButtons();
    emit connectionChanged(false, QString(), QString());
}

void TerminalPanel::syncButtons()
{
    const bool hasHost = host_.has_value();
    connectButton_->setEnabled(hasHost && !connecting_ && connectedHostId_.isEmpty());
    disconnectButton_->setEnabled(hasHost && !connectedHostId_.isEmpty());
}

// ---------------------------------------------------------------- CommandPanel
CommandPanel::CommandPanel(std::shared_ptr<ssh::SshService> service, QWidget *parent)
    : QWidget(parent), service_(std::move(service))
{
    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(12, 12, 12, 12);
    layout->setSpacing(10);

    hostLabel_ = new QLabel(QStringLiteral("目标：未选择主机"));
    hostLabel_->setObjectName(QStringLiteral("muted"));
    layout->addWidget(hostLabel_);

    auto *row = new QHBoxLayout();
    row->setSpacing(8);
    commandEdit_ = new QComboBox();
    commandEdit_->setEditable(true);
    commandEdit_->setMinimumHeight(32);
    commandEdit_->lineEdit()->setPlaceholderText(
        QStringLiteral("输入要在远端执行的命令，例如 uname -a"));
    timeoutSpin_ = new QSpinBox();
    timeoutSpin_->setRange(1, 600);
    timeoutSpin_->setValue(60);
    timeoutSpin_->setSuffix(QStringLiteral(" 秒"));
    timeoutSpin_->setFixedWidth(110);
    runButton_ = new QPushButton(QStringLiteral("执行"));
    runButton_->setObjectName(QStringLiteral("primary"));
    row->addWidget(commandEdit_, 1);
    row->addWidget(timeoutSpin_);
    row->addWidget(runButton_);
    layout->addLayout(row);

    output_ = new QPlainTextEdit();
    output_->setReadOnly(true);
    output_->setPlaceholderText(QStringLiteral("命令输出将显示在这里"));
    layout->addWidget(output_, 1);

    connect(runButton_, &QPushButton::clicked, this, &CommandPanel::runCommand);
    connect(commandEdit_->lineEdit(), &QLineEdit::returnPressed, this, &CommandPanel::runCommand);
}

void CommandPanel::setHost(const std::optional<core::Host> &host)
{
    host_ = host;
    hostLabel_->setText(host ? QStringLiteral("目标：%1  ·  %2").arg(host->display(), host->endpoint())
                             : QStringLiteral("目标：未选择主机"));
    runButton_->setEnabled(host.has_value());
}

void CommandPanel::appendHistory(const QString &command)
{
    if (history_.contains(command))
        history_.removeAll(command);
    history_.prepend(command);
    while (history_.size() > 30)
        history_.removeLast();
    commandEdit_->clear();
    commandEdit_->addItems(history_);
    commandEdit_->setCurrentText(command);
}

void CommandPanel::runCommand()
{
    if (!host_) {
        QMessageBox::information(this, QStringLiteral("未选择主机"),
                                 QStringLiteral("请先在左侧选择一台主机。"));
        return;
    }
    const QString command = commandEdit_->currentText().trimmed();
    if (command.isEmpty())
        return;
    appendHistory(command);

    runButton_->setEnabled(false);
    output_->setPlainText(QStringLiteral("$ %1\n\n执行中…").arg(command));

    const double timeout = timeoutSpin_->value();
    const QString hostId = host_->id;
    auto result = std::make_shared<QJsonObject>();
    runAsync(
        this,
        [this, hostId, command, timeout, result] {
            *result = service_->execute(command, hostId, QString(), timeout).toJson();
        },
        [this, result] {
            runButton_->setEnabled(host_.has_value());
            QString text = QStringLiteral("$ %1\n\n").arg(result->value(QStringLiteral("host")).toString());
            text += result->value(QStringLiteral("stdout")).toString();
            const QString err = result->value(QStringLiteral("stderr")).toString();
            if (!err.isEmpty())
                text += QStringLiteral("\n[stderr]\n") + err;
            text += QStringLiteral("\n[退出码 %1 · 用时 %2 ms%3]")
                        .arg(result->value(QStringLiteral("exit_code")).toInt())
                        .arg(result->value(QStringLiteral("duration_ms")).toInt())
                        .arg(result->value(QStringLiteral("timed_out")).toBool()
                                 ? QStringLiteral(" · 已超时")
                                 : QString());
            output_->setPlainText(text);
        },
        [this](const QString &message) {
            runButton_->setEnabled(host_.has_value());
            output_->setPlainText(QStringLiteral("执行失败：%1").arg(message));
        });
}

// ---------------------------------------------------------------- SftpPanel
SftpPanel::SftpPanel(std::shared_ptr<ssh::SshService> service, QWidget *parent)
    : QWidget(parent), service_(std::move(service))
{
    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(12, 12, 12, 12);
    layout->setSpacing(10);

    hostLabel_ = new QLabel(QStringLiteral("目标：未选择主机"));
    hostLabel_->setObjectName(QStringLiteral("muted"));
    layout->addWidget(hostLabel_);

    auto *row = new QHBoxLayout();
    row->setSpacing(8);
    auto *upButton = new QPushButton(QStringLiteral("上级"));
    pathEdit_ = new QLineEdit();
    pathEdit_->setText(currentPath_);
    auto *goButton = new QPushButton(QStringLiteral("转到"));
    auto *refreshButton = new QPushButton(QStringLiteral("刷新"));
    row->addWidget(upButton);
    row->addWidget(pathEdit_, 1);
    row->addWidget(goButton);
    row->addWidget(refreshButton);
    layout->addLayout(row);

    table_ = new QTableWidget(0, 4);
    table_->setHorizontalHeaderLabels({QStringLiteral("名称"), QStringLiteral("大小"),
                                       QStringLiteral("修改时间"), QStringLiteral("权限")});
    table_->horizontalHeader()->setSectionResizeMode(0, QHeaderView::Stretch);
    table_->verticalHeader()->setVisible(false);
    table_->setSelectionBehavior(QAbstractItemView::SelectRows);
    table_->setSelectionMode(QAbstractItemView::SingleSelection);
    table_->setEditTriggers(QAbstractItemView::NoEditTriggers);
    table_->setAlternatingRowColors(true);
    layout->addWidget(table_, 1);

    auto *actions = new QHBoxLayout();
    actions->setSpacing(8);
    auto *uploadButton = new QPushButton(QStringLiteral("上传"));
    auto *downloadButton = new QPushButton(QStringLiteral("下载"));
    auto *mkdirButton = new QPushButton(QStringLiteral("新建目录"));
    auto *deleteButton = new QPushButton(QStringLiteral("删除"));
    deleteButton->setObjectName(QStringLiteral("danger"));
    statusLabel_ = new QLabel(QStringLiteral("未连接"));
    statusLabel_->setObjectName(QStringLiteral("muted"));
    actions->addWidget(uploadButton);
    actions->addWidget(downloadButton);
    actions->addWidget(mkdirButton);
    actions->addWidget(deleteButton);
    actions->addStretch(1);
    actions->addWidget(statusLabel_);
    layout->addLayout(actions);

    connect(upButton, &QPushButton::clicked, this, &SftpPanel::goUp);
    connect(refreshButton, &QPushButton::clicked, this, &SftpPanel::refresh);
    connect(goButton, &QPushButton::clicked, this,
            [this] { scanDirectory(pathEdit_->text().trimmed()); });
    connect(pathEdit_, &QLineEdit::returnPressed, this,
            [this] { scanDirectory(pathEdit_->text().trimmed()); });
    connect(uploadButton, &QPushButton::clicked, this, &SftpPanel::upload);
    connect(downloadButton, &QPushButton::clicked, this, &SftpPanel::download);
    connect(mkdirButton, &QPushButton::clicked, this, &SftpPanel::makeDirectory);
    connect(deleteButton, &QPushButton::clicked, this, &SftpPanel::removeSelected);
    connect(table_, &QTableWidget::cellDoubleClicked, this, [this](int row, int) {
        if (row < 0 || row >= entries_.size())
            return;
        const QJsonObject entry = entries_.at(row).toObject();
        if (entry.value(QStringLiteral("is_dir")).toBool()) {
            goInto(entry.value(QStringLiteral("path")).toString());
            return;
        }
        table_->selectRow(row);
        download();
    });
}

void SftpPanel::setHost(const std::optional<core::Host> &host)
{
    host_ = host;
    loaded_ = false;
    entries_ = QJsonArray();
    table_->setRowCount(0);
    hostLabel_->setText(host ? QStringLiteral("目标：%1  ·  %2").arg(host->display(), host->endpoint())
                             : QStringLiteral("目标：未选择主机"));
    statusLabel_->setText(host ? QStringLiteral("双击目录进入，选择文件后可下载")
                               : QStringLiteral("未连接"));
}

void SftpPanel::ensureLoaded()
{
    if (!host_ || loaded_ || busy_)
        return;
    refresh();
}

void SftpPanel::refresh()
{
    if (!host_) {
        QMessageBox::information(this, QStringLiteral("未选择主机"),
                                 QStringLiteral("请先在左侧选择一台主机。"));
        return;
    }
    scanDirectory(currentPath_);
}

void SftpPanel::goUp()
{
    QString path = currentPath_;
    if (path.isEmpty())
        path = QStringLiteral(".");
    if (path == QLatin1String("/") || path == QLatin1String("."))
        return;
    if (path.endsWith(QLatin1Char('/')))
        path.chop(1);
    const int slash = path.lastIndexOf(QLatin1Char('/'));
    if (slash < 0)
        path = QStringLiteral(".");
    else if (slash == 0)
        path = QStringLiteral("/");
    else
        path = path.left(slash);
    scanDirectory(path);
}

void SftpPanel::goInto(const QString &path)
{
    scanDirectory(path);
}

void SftpPanel::scanDirectory(const QString &path)
{
    if (!host_ || busy_)
        return;
    const QString target = path.trimmed().isEmpty() ? QStringLiteral(".") : path.trimmed();
    busy_ = true;
    statusLabel_->setText(QStringLiteral("读取目录…"));
    const QString hostId = host_->id;
    auto listing = std::make_shared<QJsonObject>();
    runAsync(
        this, [this, hostId, target, listing] { *listing = service_->sftpList(hostId, target); },
        [this, listing, target] {
            busy_ = false;
            currentPath_ = target;
            pathEdit_->setText(target);
            applyListing(*listing);
            loaded_ = true;
        },
        [this](const QString &message) {
            busy_ = false;
            statusLabel_->setText(QStringLiteral("读取失败"));
            showError(message);
        });
}

void SftpPanel::applyListing(const QJsonObject &listing)
{
    entries_ = listing.value(QStringLiteral("entries")).toArray();
    table_->setRowCount(entries_.size());
    for (int row = 0; row < entries_.size(); ++row) {
        const QJsonObject entry = entries_.at(row).toObject();
        const bool isDir = entry.value(QStringLiteral("is_dir")).toBool();
        const QString name = entry.value(QStringLiteral("name")).toString();
        auto *nameItem = new QTableWidgetItem(isDir ? QStringLiteral("[%1]").arg(name) : name);
        nameItem->setToolTip(entry.value(QStringLiteral("path")).toString());
        table_->setItem(row, 0, nameItem);
        table_->setItem(row, 1,
                        new QTableWidgetItem(isDir ? QStringLiteral("-")
                                                   : formatSize(entry.value(QStringLiteral("size")).toDouble())));
        QString mtime = entry.value(QStringLiteral("mtime")).toString();
        mtime.replace(QLatin1Char('T'), QLatin1Char(' '));
        table_->setItem(row, 2, new QTableWidgetItem(mtime));
        table_->setItem(row, 3, new QTableWidgetItem(entry.value(QStringLiteral("mode")).toString()));
    }
    statusLabel_->setText(QStringLiteral("%1 项 · %2").arg(entries_.size()).arg(currentPath_));
}

void SftpPanel::showError(const QString &message)
{
    QMessageBox::critical(this, QStringLiteral("SFTP 操作失败"), message);
}

void SftpPanel::upload()
{
    if (!host_)
        return;
    const QString local = QFileDialog::getOpenFileName(this, QStringLiteral("选择要上传的文件"));
    if (local.isEmpty())
        return;
    const QString remote = joinPath(currentPath_, QFileInfo(local).fileName());
    const QString hostId = host_->id;
    statusLabel_->setText(QStringLiteral("上传中…"));
    auto result = std::make_shared<QJsonObject>();
    runAsync(
        this, [this, hostId, local, remote, result] { *result = service_->sftpUpload(hostId, local, remote); },
        [this, local, remote, result] {
            statusLabel_->setText(QStringLiteral("已上传 %1（%2）")
                                      .arg(remote, formatSize(result->value(QStringLiteral("bytes")).toDouble())));
            QMessageBox::information(this, QStringLiteral("上传完成"),
                                     QStringLiteral("%1\n→ %2").arg(local, remote));
            refresh();
        },
        [this](const QString &message) {
            statusLabel_->setText(QStringLiteral("上传失败"));
            showError(message);
        });
}

void SftpPanel::download()
{
    if (!host_)
        return;
    const int row = table_->currentRow();
    if (row < 0 || row >= entries_.size()) {
        QMessageBox::information(this, QStringLiteral("未选择文件"),
                                 QStringLiteral("请先在列表中选择一个文件。"));
        return;
    }
    const QJsonObject entry = entries_.at(row).toObject();
    if (entry.value(QStringLiteral("is_dir")).toBool()) {
        QMessageBox::information(this, QStringLiteral("选择的是目录"),
                                 QStringLiteral("请选择文件后再下载。"));
        return;
    }
    const QString remote = entry.value(QStringLiteral("path")).toString();
    const QString suggested =
        QDir::homePath() + QLatin1Char('/') + entry.value(QStringLiteral("name")).toString();
    const QString local = QFileDialog::getSaveFileName(this, QStringLiteral("保存到"), suggested);
    if (local.isEmpty())
        return;
    const QString hostId = host_->id;
    statusLabel_->setText(QStringLiteral("下载中…"));
    auto result = std::make_shared<QJsonObject>();
    runAsync(
        this, [this, hostId, remote, local, result] { *result = service_->sftpDownload(hostId, remote, local); },
        [this, remote, local, result] {
            statusLabel_->setText(QStringLiteral("已下载 %1（%2）")
                                      .arg(local, formatSize(result->value(QStringLiteral("bytes")).toDouble())));
            QMessageBox::information(this, QStringLiteral("下载完成"),
                                     QStringLiteral("%1\n→ %2").arg(remote, local));
        },
        [this](const QString &message) {
            statusLabel_->setText(QStringLiteral("下载失败"));
            showError(message);
        });
}

void SftpPanel::makeDirectory()
{
    if (!host_)
        return;
    bool ok = false;
    const QString name = QInputDialog::getText(this, QStringLiteral("新建目录"), QStringLiteral("目录名"),
                                               QLineEdit::Normal, QString(), &ok);
    if (!ok || name.trimmed().isEmpty())
        return;
    const QString path = joinPath(currentPath_, name.trimmed());
    const QString hostId = host_->id;
    runAsync(
        this, [this, hostId, path] { service_->sftpMkdir(hostId, path); }, [this] { refresh(); },
        [this](const QString &message) { showError(message); });
}

void SftpPanel::removeSelected()
{
    if (!host_)
        return;
    const int row = table_->currentRow();
    if (row < 0 || row >= entries_.size())
        return;
    const QJsonObject entry = entries_.at(row).toObject();
    const QString path = entry.value(QStringLiteral("path")).toString();
    const QString name = entry.value(QStringLiteral("name")).toString();
    const auto answer = QMessageBox::question(
        this, QStringLiteral("删除远端路径"),
        QStringLiteral("确定删除「%1」？\n目录会递归删除，且不可恢复。").arg(name),
        QMessageBox::Yes | QMessageBox::No, QMessageBox::No);
    if (answer != QMessageBox::Yes)
        return;

    const bool isDir = entry.value(QStringLiteral("is_dir")).toBool();
    const QString hostId = host_->id;
    runAsync(
        this, [this, hostId, path, isDir] { service_->sftpRemove(hostId, path, isDir); },
        [this] { refresh(); }, [this](const QString &message) { showError(message); });
}

// ---------------------------------------------------------------- TunnelPanel
TunnelPanel::TunnelPanel(std::shared_ptr<ssh::SshService> service, QWidget *parent)
    : QWidget(parent), service_(std::move(service))
{
    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(12, 12, 12, 12);
    layout->setSpacing(10);

    hostLabel_ = new QLabel(QStringLiteral("未选择主机"));
    hostLabel_->setObjectName(QStringLiteral("muted"));
    layout->addWidget(hostLabel_);

    auto *form = new QHBoxLayout();
    form->setSpacing(8);
    localPort_ = new QSpinBox();
    localPort_->setRange(0, 65535);
    localPort_->setValue(0);
    localPort_->setFixedWidth(110);
    remoteHost_ = new QLineEdit(QStringLiteral("127.0.0.1"));
    remotePort_ = new QSpinBox();
    remotePort_->setRange(1, 65535);
    remotePort_->setValue(80);
    remotePort_->setFixedWidth(110);
    startButton_ = new QPushButton(QStringLiteral("启动转发"));
    startButton_->setObjectName(QStringLiteral("primary"));
    form->addWidget(new QLabel(QStringLiteral("本地端口")));
    form->addWidget(localPort_);
    form->addWidget(new QLabel(QStringLiteral("→ 目标")));
    form->addWidget(remoteHost_, 1);
    form->addWidget(remotePort_);
    form->addWidget(startButton_);
    layout->addLayout(form);

    table_ = new QTableWidget(0, 5);
    table_->setHorizontalHeaderLabels({QStringLiteral("主机"), QStringLiteral("本地"),
                                       QStringLiteral("目标"), QStringLiteral("状态"),
                                       QStringLiteral("启动时间")});
    table_->horizontalHeader()->setSectionResizeMode(0, QHeaderView::Stretch);
    table_->verticalHeader()->setVisible(false);
    table_->setSelectionBehavior(QAbstractItemView::SelectRows);
    table_->setSelectionMode(QAbstractItemView::SingleSelection);
    table_->setEditTriggers(QAbstractItemView::NoEditTriggers);
    table_->setAlternatingRowColors(true);
    layout->addWidget(table_, 1);

    auto *footer = new QHBoxLayout();
    stopButton_ = new QPushButton(QStringLiteral("停止选中转发"));
    footer->addWidget(stopButton_);
    footer->addStretch(1);
    layout->addLayout(footer);

    connect(startButton_, &QPushButton::clicked, this, &TunnelPanel::startTunnel);
    connect(stopButton_, &QPushButton::clicked, this, &TunnelPanel::stopTunnel);
    connect(table_, &QTableWidget::itemSelectionChanged, this, &TunnelPanel::syncButtons);
    syncButtons();
}

void TunnelPanel::setHost(const std::optional<core::Host> &host)
{
    host_ = host;
    hostLabel_->setText(host ? QStringLiteral("目标：%1  ·  %2").arg(host->display(), host->endpoint())
                             : QStringLiteral("未选择主机"));
    startButton_->setEnabled(host.has_value());
}

void TunnelPanel::refresh()
{
    tunnels_ = service_->listTunnels();
    table_->setRowCount(tunnels_.size());
    for (int row = 0; row < tunnels_.size(); ++row) {
        const QJsonObject tunnel = tunnels_.at(row).toObject();
        table_->setItem(row, 0, new QTableWidgetItem(tunnel.value(QStringLiteral("host_name")).toString()));
        table_->setItem(row, 1, new QTableWidgetItem(tunnel.value(QStringLiteral("local")).toString()));
        table_->setItem(row, 2, new QTableWidgetItem(tunnel.value(QStringLiteral("remote")).toString()));
        table_->setItem(row, 3,
                        new QTableWidgetItem(tunnel.value(QStringLiteral("active")).toBool()
                                                 ? QStringLiteral("运行中")
                                                 : QStringLiteral("已停止")));
        QString started = tunnel.value(QStringLiteral("started_at")).toString();
        started.replace(QLatin1Char('T'), QLatin1Char(' '));
        table_->setItem(row, 4, new QTableWidgetItem(started));
    }
    syncButtons();
}

void TunnelPanel::syncButtons()
{
    stopButton_->setEnabled(table_->currentRow() >= 0);
}

void TunnelPanel::startTunnel()
{
    if (!host_) {
        QMessageBox::information(this, QStringLiteral("未选择主机"),
                                 QStringLiteral("请先在左侧选择一台主机。"));
        return;
    }
    startButton_->setEnabled(false);
    const QString hostId = host_->id;
    const int localPort = localPort_->value();
    const QString remoteHost = remoteHost_->text().trimmed().isEmpty()
        ? QStringLiteral("127.0.0.1")
        : remoteHost_->text().trimmed();
    const int remotePort = remotePort_->value();
    auto info = std::make_shared<QJsonObject>();
    runAsync(
        this,
        [this, hostId, localPort, remoteHost, remotePort, info] {
            *info = service_->tunnelStart(hostId, localPort, remoteHost, remotePort);
        },
        [this, info] {
            startButton_->setEnabled(host_.has_value());
            refresh();
            QMessageBox::information(this, QStringLiteral("转发已启动"),
                                     QStringLiteral("本地 %1  →  %2")
                                         .arg(info->value(QStringLiteral("local")).toString(),
                                              info->value(QStringLiteral("remote")).toString()));
        },
        [this](const QString &message) {
            startButton_->setEnabled(host_.has_value());
            QMessageBox::critical(this, QStringLiteral("端口转发失败"), message);
        });
}

void TunnelPanel::stopTunnel()
{
    const int row = table_->currentRow();
    if (row < 0 || row >= tunnels_.size())
        return;
    const QString tunnelId = tunnels_.at(row).toObject().value(QStringLiteral("tunnel_id")).toString();
    stopButton_->setEnabled(false);
    runAsync(
        this, [this, tunnelId] { service_->tunnelStop(tunnelId); }, [this] { refresh(); },
        [this](const QString &message) {
            QMessageBox::critical(this, QStringLiteral("停止转发失败"), message);
        });
}

// ---------------------------------------------------------------- SettingsPanel
SettingsPanel::SettingsPanel(QWidget *parent)
    : QWidget(parent)
{
    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(12, 12, 12, 12);
    layout->setSpacing(12);

    auto *policyBox = new QGroupBox(QStringLiteral("MCP 写操作策略"));
    auto *policyForm = new QFormLayout(policyBox);
    policyForm->setHorizontalSpacing(12);
    policyForm->setVerticalSpacing(8);
    policy_ = new QComboBox();
    policy_->addItem(QStringLiteral("每次写操作都在本窗口确认（推荐）"), QStringLiteral("confirm"));
    policy_->addItem(QStringLiteral("允许所有写操作，无需确认"), QStringLiteral("allow"));
    policy_->addItem(QStringLiteral("禁止所有 MCP 写操作（只读）"), QStringLiteral("deny"));
    confirmTimeout_ = new QSpinBox();
    confirmTimeout_->setRange(5, 600);
    confirmTimeout_->setSuffix(QStringLiteral(" 秒"));
    confirmTimeout_->setFixedWidth(150);
    connectTimeout_ = new QSpinBox();
    connectTimeout_->setRange(3, 300);
    connectTimeout_->setSuffix(QStringLiteral(" 秒"));
    connectTimeout_->setFixedWidth(150);
    confirmStatus_ = new QLabel(QStringLiteral("未启动（MCP 写操作将无法确认）"));
    confirmStatus_->setObjectName(QStringLiteral("muted"));
    hint_ = new QLabel();
    hint_->setObjectName(QStringLiteral("muted"));
    hint_->setWordWrap(true);
    auto *saveButton = new QPushButton(QStringLiteral("保存设置"));
    saveButton->setObjectName(QStringLiteral("primary"));
    connect(saveButton, &QPushButton::clicked, this, &SettingsPanel::save);
    auto *saveRow = new QHBoxLayout();
    saveRow->addWidget(saveButton);
    saveRow->addStretch(1);
    saveInfo_ = new QLabel();
    saveInfo_->setObjectName(QStringLiteral("muted"));
    policyForm->addRow(QStringLiteral("策略"), policy_);
    policyForm->addRow(QStringLiteral("确认超时"), confirmTimeout_);
    policyForm->addRow(QStringLiteral("连接超时"), connectTimeout_);
    policyForm->addRow(QStringLiteral("确认服务"), confirmStatus_);
    policyForm->addRow(hint_);
    policyForm->addRow(saveRow);
    policyForm->addRow(saveInfo_);
    layout->addWidget(policyBox);

    auto *mcpBox = new QGroupBox(QStringLiteral("MCP 服务（内置 HTTP，供 opencode 连接）"));
    auto *mcpForm = new QFormLayout(mcpBox);
    mcpForm->setHorizontalSpacing(12);
    mcpForm->setVerticalSpacing(8);
    mcpEnabled_ = new QCheckBox(QStringLiteral("随界面启动并开放本地 MCP 服务"));
    mcpEnabled_->setToolTip(QStringLiteral("关闭时 opencode 无法连接；开启后仅在 127.0.0.1 提供 MCP"));
    mcpPort_ = new QSpinBox();
    mcpPort_->setRange(1024, 65535);
    mcpPort_->setValue(39217);
    mcpPort_->setFixedWidth(150);
    mcpToken_ = new QLineEdit();
    mcpToken_->setReadOnly(true);
    auto *regenButton = new QPushButton(QStringLiteral("重新生成令牌"));
    connect(regenButton, &QPushButton::clicked, this, &SettingsPanel::regenerateToken);
    auto *tokenRow = new QHBoxLayout();
    tokenRow->setContentsMargins(0, 0, 0, 0);
    tokenRow->setSpacing(8);
    tokenRow->addWidget(mcpToken_, 1);
    tokenRow->addWidget(regenButton);
    mcpStatus_ = new QLabel(QStringLiteral("未开放"));
    mcpStatus_->setObjectName(QStringLiteral("muted"));
    auto *mcpHint = new QLabel(
        QStringLiteral("勾选并保存后 MCP 才会随界面启动，关闭窗口即停止。写操作仍按上面的策略在窗口内确认；"
                       "令牌用于本机鉴权，重新生成后需要同步更新 opencode 配置。"));
    mcpHint->setObjectName(QStringLiteral("muted"));
    mcpHint->setWordWrap(true);
    mcpForm->addRow(QStringLiteral("启用"), mcpEnabled_);
    mcpForm->addRow(QStringLiteral("监听端口"), mcpPort_);
    mcpForm->addRow(QStringLiteral("访问令牌"), tokenRow);
    mcpForm->addRow(QStringLiteral("状态"), mcpStatus_);
    mcpForm->addRow(mcpHint);
    layout->addWidget(mcpBox);

    auto *pathBox = new QGroupBox(QStringLiteral("数据位置"));
    auto *pathLayout = new QHBoxLayout(pathBox);
    pathLayout->setSpacing(8);
    dataDir_ = new QLabel(core::appDir());
    dataDir_->setObjectName(QStringLiteral("muted"));
    dataDir_->setTextInteractionFlags(Qt::TextSelectableByMouse);
    auto *openDir = new QPushButton(QStringLiteral("打开目录"));
    connect(openDir, &QPushButton::clicked, this, [this] {
        QDesktopServices::openUrl(QUrl::fromLocalFile(dataDir_->text()));
    });
    pathLayout->addWidget(dataDir_, 1);
    pathLayout->addWidget(openDir);
    layout->addWidget(pathBox);

    auto *integration = new QGroupBox(QStringLiteral("opencode 连接配置"));
    auto *integrationLayout = new QVBoxLayout(integration);
    integrationLayout->setSpacing(8);
    auto *tip = new QLabel(
        QStringLiteral("把下面的配置合并到项目的 opencode.json（或全局配置）。MCP 服务在本窗口内运行，"
                       "所以使用前请先勾选上面的“启用”并保存，然后重启 opencode。"));
    tip->setWordWrap(true);
    tip->setObjectName(QStringLiteral("muted"));
    integrationLayout->addWidget(tip);
    snippet_ = new QPlainTextEdit();
    snippet_->setReadOnly(true);
    snippet_->setFixedHeight(180);
    integrationLayout->addWidget(snippet_);
    auto *copyButton = new QPushButton(QStringLiteral("复制配置"));
    connect(copyButton, &QPushButton::clicked, this, &SettingsPanel::copySnippet);
    integrationLayout->addWidget(copyButton, 0, Qt::AlignLeft);
    layout->addWidget(integration);
    layout->addStretch(1);

    connect(policy_, QOverload<int>::of(&QComboBox::currentIndexChanged), this,
            [this](int) { updateHint(); });
    connect(mcpPort_, QOverload<int>::of(&QSpinBox::valueChanged), this,
            [this](int) { refreshSnippet(); });
    connect(mcpEnabled_, &QCheckBox::toggled, this, [this](bool) { refreshSnippet(); });

    load(core::Settings::load());
}

void SettingsPanel::load(const core::Settings &settings)
{
    settings_ = settings.normalized();
    const int index = policy_->findData(settings_.writePolicy);
    policy_->setCurrentIndex(index < 0 ? 0 : index);
    confirmTimeout_->setValue(settings_.confirmTimeout);
    connectTimeout_->setValue(settings_.connectTimeout);
    mcpEnabled_->setChecked(settings_.mcpEnabled);
    mcpPort_->setValue(settings_.mcpPort);
    mcpToken_->setText(settings_.mcpToken);
    dataDir_->setText(core::appDir());
    refreshSnippet();
    updateHint();
}

core::Settings SettingsPanel::currentSettings() const
{
    core::Settings settings;
    settings.writePolicy = policy_->currentData().toString();
    settings.confirmTimeout = confirmTimeout_->value();
    settings.connectTimeout = connectTimeout_->value();
    settings.mcpEnabled = mcpEnabled_->isChecked();
    settings.mcpPort = mcpPort_->value();
    settings.mcpToken = mcpToken_->text().trimmed();
    return settings.normalized();
}

void SettingsPanel::save()
{
    if (mcpToken_->text().trimmed().isEmpty())
        mcpToken_->setText(core::Settings::newToken());
    core::Settings settings = currentSettings();
    if (settings.mcpEnabled && settings.mcpToken.isEmpty()) {
        settings.mcpToken = core::Settings::newToken();
        mcpToken_->setText(settings.mcpToken);
    }
    try {
        settings.save();
    } catch (const std::exception &error) {
        QMessageBox::critical(this, QStringLiteral("保存失败"), QString::fromUtf8(error.what()));
        return;
    }
    settings_ = settings;
    emit settingsSaved(settings);
    const QString mcpState =
        settings.mcpEnabled ? QStringLiteral("MCP 已开启") : QStringLiteral("MCP 已关闭");
    saveInfo_->setText(QStringLiteral("设置已保存 · 策略 %1 · %2").arg(settings.writePolicy, mcpState));
    refreshSnippet();
}

void SettingsPanel::updateHint()
{
    const QString policy = policy_->currentData().toString();
    if (policy == QLatin1String("allow")) {
        hint_->setText(QStringLiteral("AI 可直接执行任意设置变更与远端命令，请只在可信环境使用。"));
    } else if (policy == QLatin1String("deny")) {
        hint_->setText(QStringLiteral("MCP 只能读取主机列表、目录与文件，所有变更需在桌面客户端手动操作。"));
    } else {
        hint_->setText(QStringLiteral(
            "AI 每次增删改主机、执行命令、传文件时，都会弹出确认框；未开放 MCP 时 AI 无法连接。"));
    }
}

void SettingsPanel::refreshSnippet()
{
    core::Settings settings = currentSettings();
    if (settings.mcpToken.isEmpty())
        settings.mcpToken = mcpToken_->text().trimmed();
    snippet_->setPlainText(QString::fromUtf8(
        QJsonDocument(core::opencodeConfigSnippet(settings)).toJson(QJsonDocument::Indented)));
}

void SettingsPanel::regenerateToken()
{
    mcpToken_->setText(core::Settings::newToken());
    refreshSnippet();
    saveInfo_->setText(QStringLiteral("令牌已更新，点击“保存设置”后生效"));
}

void SettingsPanel::setConfirmStatus(const QString &text)
{
    confirmStatus_->setText(text);
}

void SettingsPanel::setMcpStatus(const QString &text)
{
    mcpStatus_->setText(text);
}

void SettingsPanel::copySnippet()
{
    QApplication::clipboard()->setText(snippet_->toPlainText());
    saveInfo_->setText(QStringLiteral("opencode 配置已复制到剪贴板"));
}

} // namespace gui
