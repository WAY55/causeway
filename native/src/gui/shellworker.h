#pragma once

#include "ssh/sshservice.h"

#include <QByteArray>
#include <QObject>
#include <QString>

#include <memory>
#include <mutex>

namespace gui {

class ShellWorker : public QObject {
    Q_OBJECT
public:
    explicit ShellWorker(QObject *parent = nullptr);
    ~ShellWorker() override;

    void open(std::shared_ptr<ssh::SshService> service, const QString &hostId, int cols, int rows);
    void send(const QByteArray &payload);
    void resize(int cols, int rows);
    void close();
    bool isOpen() const;

signals:
    void opened();
    void failed(const QString &message);
    void dataReceived(const QByteArray &chunk);
    void closedSignal();

private:
    mutable std::mutex mutex_;
    std::shared_ptr<ssh::ShellSession> shell_;
    std::shared_ptr<ssh::SshService> service_;
};

} // namespace gui
