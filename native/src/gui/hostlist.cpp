#include "gui/hostlist.h"

#include "gui/theme.h"

#include <QHBoxLayout>
#include <QLabel>
#include <QLineEdit>
#include <QListWidget>
#include <QListWidgetItem>
#include <QMenu>
#include <QFileInfo>
#include <QMessageBox>
#include <QTimer>
#include <QPushButton>
#include <QVBoxLayout>

namespace gui {

HostListPanel::HostListPanel(std::shared_ptr<core::HostStore> store, QWidget *parent)
    : QWidget(parent), store_(std::move(store))
{
    setMinimumWidth(260);

    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(12, 12, 8, 12);
    layout->setSpacing(10);

    auto *header = new QHBoxLayout();
    auto *title = new QLabel(QStringLiteral("SSH 主机"));
    title->setObjectName(QStringLiteral("title"));
    countLabel_ = new QLabel(QStringLiteral("0"));
    countLabel_->setObjectName(QStringLiteral("muted"));
    header->addWidget(title);
    header->addWidget(countLabel_);
    header->addStretch(1);
    layout->addLayout(header);

    search_ = new QLineEdit();
    search_->setPlaceholderText(QStringLiteral("搜索名称 / 地址 / 用户 / 标签"));
    search_->setClearButtonEnabled(true);
    layout->addWidget(search_);

    list_ = new QListWidget();
    list_->setVerticalScrollMode(QAbstractItemView::ScrollPerPixel);
    list_->setSelectionMode(QAbstractItemView::SingleSelection);
    list_->setContextMenuPolicy(Qt::CustomContextMenu);
    layout->addWidget(list_, 1);

    auto *actions = new QHBoxLayout();
    actions->setSpacing(6);
    auto *newButton = new QPushButton(QStringLiteral("新建"));
    newButton->setObjectName(QStringLiteral("primary"));
    editButton_ = new QPushButton(QStringLiteral("编辑"));
    deleteButton_ = new QPushButton(QStringLiteral("删除"));
    deleteButton_->setObjectName(QStringLiteral("danger"));
    actions->addWidget(newButton);
    actions->addWidget(editButton_);
    actions->addWidget(deleteButton_);
    layout->addLayout(actions);

    auto *connectRow = new QHBoxLayout();
    connectRow->setSpacing(6);
    connectButton_ = new QPushButton(QStringLiteral("连接"));
    connectButton_->setObjectName(QStringLiteral("primary"));
    disconnectButton_ = new QPushButton(QStringLiteral("断开"));
    connectRow->addWidget(connectButton_, 1);
    connectRow->addWidget(disconnectButton_, 1);
    layout->addLayout(connectRow);

    connect(search_, &QLineEdit::textChanged, this, [this](const QString &) { refresh(); });
    connect(list_, &QListWidget::currentRowChanged, this, [this](int) { onCurrentRowChanged(); });
    connect(list_, &QListWidget::itemDoubleClicked, this, [this](QListWidgetItem *) {
        emit connectRequested();
    });
    connect(list_, &QWidget::customContextMenuRequested, this, &HostListPanel::showContextMenu);
    connect(newButton, &QPushButton::clicked, this, &HostListPanel::newRequested);
    connect(editButton_, &QPushButton::clicked, this, &HostListPanel::editRequested);
    connect(deleteButton_, &QPushButton::clicked, this, &HostListPanel::deleteRequested);
    connect(connectButton_, &QPushButton::clicked, this, &HostListPanel::connectRequested);
    connect(disconnectButton_, &QPushButton::clicked, this, &HostListPanel::disconnectRequested);

    refresh();

    refreshTimer_ = new QTimer(this);
    refreshTimer_->setInterval(2000);
    connect(refreshTimer_, &QTimer::timeout, this, &HostListPanel::checkForChanges);
    refreshTimer_->start();
}

void HostListPanel::checkForChanges()
{
    const qint64 modified = QFileInfo(store_->path()).lastModified().toMSecsSinceEpoch();
    if (modified == lastModified_)
        return;
    lastModified_ = modified;
    refresh(currentHostId());
}

void HostListPanel::refresh(const QString &selectId)
{
    const QString currentId = selectId.isEmpty() ? currentHostId() : selectId;
    try {
        hosts_ = store_->find(search_->text());
    } catch (const std::exception &error) {
        hosts_.clear();
        if (!storeErrorShown_) {
            storeErrorShown_ = true;
            QMessageBox::critical(this, QStringLiteral("主机清单不可用"),
                                  QString::fromUtf8(error.what()));
        }
    }

    lastModified_ = QFileInfo(store_->path()).lastModified().toMSecsSinceEpoch();
    updating_ = true;
    list_->clear();
    for (const core::Host &host : hosts_) {
        auto *item = new QListWidgetItem();
        item->setData(Qt::UserRole, host.id);
        item->setSizeHint(QSize(0, 54));
        item->setToolTip(QStringLiteral("%1\n%2").arg(host.display(), host.endpoint()));

        auto *widget = new QWidget();
        widget->setAttribute(Qt::WA_TransparentForMouseEvents, true);
        auto *box = new QVBoxLayout(widget);
        box->setContentsMargins(10, 6, 8, 6);
        box->setSpacing(2);

        QString nameText = host.display();
        if (!connectedHostId_.isEmpty() && host.id == connectedHostId_)
            nameText = QStringLiteral("● ") + nameText;
        auto *name = new QLabel(nameText);
        name->setObjectName(QStringLiteral("hostName"));
        name->setAttribute(Qt::WA_TransparentForMouseEvents, true);
        if (!connectedHostId_.isEmpty() && host.id == connectedHostId_)
            name->setStyleSheet(QStringLiteral("color: %1;").arg(QLatin1String(accentColor())));

        QStringList parts;
        if (!host.group.isEmpty())
            parts.append(QStringLiteral("[%1]").arg(host.group));
        parts.append(host.endpoint());
        auto *meta = new QLabel(parts.join(QStringLiteral("  ")));
        meta->setObjectName(QStringLiteral("muted"));
        meta->setStyleSheet(QStringLiteral("color: %1;").arg(QLatin1String(mutedColor())));
        meta->setAttribute(Qt::WA_TransparentForMouseEvents, true);

        box->addWidget(name);
        box->addWidget(meta);

        list_->addItem(item);
        list_->setItemWidget(item, widget);
        if (host.id == currentId)
            list_->setCurrentItem(item);
    }
    countLabel_->setText(QString::number(hosts_.size()));
    updating_ = false;
    syncButtons();
    if (list_->currentItem() == nullptr)
        emit hostSelected(QString());
}

QString HostListPanel::currentHostId() const
{
    QListWidgetItem *item = list_->currentItem();
    return item ? item->data(Qt::UserRole).toString() : QString();
}

std::optional<core::Host> HostListPanel::currentHost() const
{
    const QString hostId = currentHostId();
    if (hostId.isEmpty())
        return std::nullopt;
    for (const core::Host &host : hosts_) {
        if (host.id == hostId)
            return host;
    }
    return std::nullopt;
}

void HostListPanel::setConnectedHost(const QString &hostId)
{
    connectedHostId_ = hostId;
    const QString keep = currentHostId();
    refresh(keep);
}

void HostListPanel::onCurrentRowChanged()
{
    if (updating_)
        return;
    syncButtons();
    emit hostSelected(currentHostId());
}

void HostListPanel::syncButtons()
{
    const bool hasHost = !currentHostId().isEmpty();
    editButton_->setEnabled(hasHost);
    deleteButton_->setEnabled(hasHost);
    connectButton_->setEnabled(hasHost);
    disconnectButton_->setEnabled(!connectedHostId_.isEmpty());
}

void HostListPanel::showContextMenu(const QPoint &position)
{
    if (!currentHost().has_value())
        return;
    QMenu menu(this);
    menu.addAction(QStringLiteral("连接"), this, &HostListPanel::connectRequested);
    menu.addAction(QStringLiteral("编辑"), this, &HostListPanel::editRequested);
    menu.addSeparator();
    menu.addAction(QStringLiteral("删除"), this, &HostListPanel::deleteRequested);
    menu.exec(list_->mapToGlobal(position));
}

} // namespace gui
