#pragma once

#include "ssh/sshconnection.h"

#include <QByteArray>

#include <atomic>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <thread>

struct _LIBSSH2_CHANNEL;
typedef struct _LIBSSH2_CHANNEL LIBSSH2_CHANNEL;

namespace ssh {

class ShellSession {
public:
    ShellSession(std::shared_ptr<SshConnection> connection, int cols, int rows);
    ~ShellSession();

    ShellSession(const ShellSession &) = delete;
    ShellSession &operator=(const ShellSession &) = delete;

    void start();
    bool send(const QByteArray &data);
    void resize(int cols, int rows);
    bool closed() const;
    void stop();

    std::function<void(const QByteArray &)> onData;
    std::function<void()> onClosed;

    int cols() const { return cols_; }
    int rows() const { return rows_; }

private:
    void run();
    bool flushWrites();
    void applyResize();

    std::shared_ptr<SshConnection> connection_;
    LIBSSH2_CHANNEL *channel_ = nullptr;
    int cols_ = 100;
    int rows_ = 30;
    std::atomic<bool> running_{false};
    std::atomic<bool> closed_{false};
    std::thread thread_;

    std::mutex queueMutex_;
    std::deque<QByteArray> pending_;
    int pendingCols_ = 0;
    int pendingRows_ = 0;
};

} // namespace ssh
