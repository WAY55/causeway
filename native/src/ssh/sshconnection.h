#pragma once

#include "core/host.h"

#include <QString>

#include <atomic>
#include <memory>
#include <mutex>
#include <stdexcept>

struct _LIBSSH2_SESSION;
typedef struct _LIBSSH2_SESSION LIBSSH2_SESSION;

namespace ssh {

class SshError : public std::runtime_error {
public:
    explicit SshError(const QString &message)
        : std::runtime_error(message.toStdString())
    {
    }
};

class SshConnection {
public:
    static std::shared_ptr<SshConnection> open(const core::Host &host, int timeoutSeconds);

    ~SshConnection();
    SshConnection(const SshConnection &) = delete;
    SshConnection &operator=(const SshConnection &) = delete;

    void close();
    bool alive() const;

    LIBSSH2_SESSION *session() const { return session_; }
    qintptr socket() const { return socket_; }
    QString serverVersion() const { return serverVersion_; }
    QString fingerprint() const { return fingerprint_; }
    QString hostDisplay() const { return host_.display(); }
    QString hostId() const { return host_.id; }
    const core::Host &host() const { return host_; }

    std::timed_mutex &mutex() { return mutex_; }

    QString lastError() const;
    void setTimeout(int milliseconds);

private:
    SshConnection() = default;

    core::Host host_;
    LIBSSH2_SESSION *session_ = nullptr;
    qintptr socket_ = -1;
    QString serverVersion_;
    QString fingerprint_;
    mutable std::atomic<bool> closed_{false};
    std::timed_mutex mutex_;
};

} // namespace ssh
