#pragma once

#include "core/host.h"

#include <QJsonObject>
#include <QString>

#include <atomic>
#include <memory>
#include <mutex>
#include <thread>

namespace ssh {

class LocalTunnel {
public:
    static std::shared_ptr<LocalTunnel> start(const core::Host &host, int localPort,
                                              const QString &remoteHost, int remotePort,
                                              int timeoutSeconds);

    ~LocalTunnel();

    LocalTunnel(const LocalTunnel &) = delete;
    LocalTunnel &operator=(const LocalTunnel &) = delete;

    void stop();
    bool active() const { return running_; }
    QJsonObject toJson() const;

    QString id;
    QString hostId;
    QString hostName;
    QString remoteHost;
    int localPort = 0;
    int remotePort = 0;
    qint64 startedAt = 0;

private:
    LocalTunnel() = default;

    void acceptLoop();
    void relayClient(qintptr clientSocket);

    core::Host host_;
    int timeoutSeconds_ = 15;
    qintptr listener_ = -1;
    std::atomic<bool> running_{false};
    std::thread acceptThread_;
};

} // namespace ssh
