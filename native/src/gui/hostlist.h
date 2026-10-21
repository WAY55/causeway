#pragma once

#include "core/host.h"
#include "core/store.h"

#include <QString>
#include <QVector>
#include <QWidget>

#include <memory>
#include <optional>

class QLabel;
class QLineEdit;
class QListWidget;
class QPushButton;
class QTimer;

namespace gui {

class HostListPanel : public QWidget {
    Q_OBJECT
public:
    explicit HostListPanel(std::shared_ptr<core::HostStore> store, QWidget *parent = nullptr);

    void refresh(const QString &selectId = QString());
    QString currentHostId() const;
    std::optional<core::Host> currentHost() const;
    void setConnectedHost(const QString &hostId);

signals:
    void hostSelected(const QString &hostId);
    void connectRequested();
    void disconnectRequested();
    void newRequested();
    void editRequested();
    void deleteRequested();

private:
    void onCurrentRowChanged();
    void syncButtons();
    void showContextMenu(const QPoint &position);
    void checkForChanges();

    std::shared_ptr<core::HostStore> store_;
    QVector<core::Host> hosts_;
    QListWidget *list_ = nullptr;
    QLineEdit *search_ = nullptr;
    QLabel *countLabel_ = nullptr;
    QPushButton *editButton_ = nullptr;
    QPushButton *deleteButton_ = nullptr;
    QPushButton *connectButton_ = nullptr;
    QPushButton *disconnectButton_ = nullptr;
    QString connectedHostId_;
    QTimer *refreshTimer_ = nullptr;
    qint64 lastModified_ = 0;
    bool updating_ = false;
    bool storeErrorShown_ = false;
};

} // namespace gui
