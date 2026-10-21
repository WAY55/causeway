#include "ssh/shellsession.h"

#include "core/log.h"

#include <QThread>

#include <winsock2.h>

#include <libssh2.h>

#include <algorithm>
#include <cstring>

namespace ssh {

namespace {

int waitSocket(qintptr socket, int timeoutMs)
{
    fd_set readSet;
    FD_ZERO(&readSet);
    FD_SET(static_cast<SOCKET>(socket), &readSet);
    timeval timeout{};
    timeout.tv_sec = timeoutMs / 1000;
    timeout.tv_usec = (timeoutMs % 1000) * 1000;
    return select(0, &readSet, nullptr, nullptr, &timeout);
}

} // namespace

ShellSession::ShellSession(std::shared_ptr<SshConnection> connection, int cols, int rows)
    : connection_(std::move(connection)), cols_(std::max(20, cols)), rows_(std::max(5, rows))
{
}

ShellSession::~ShellSession()
{
    stop();
}

void ShellSession::start()
{
    if (!connection_ || !connection_->session())
        throw SshError(QStringLiteral("SSH 会话不可用"));

    if (!connection_->mutex().try_lock_for(std::chrono::seconds(30)))
        throw SshError(QStringLiteral("连接正忙，请稍后重试"));

    LIBSSH2_SESSION *session = connection_->session();
    channel_ = libssh2_channel_open_session(session);
    if (!channel_) {
        connection_->mutex().unlock();
        throw SshError(QStringLiteral("打开终端通道失败: %1").arg(connection_->lastError()));
    }

    const QByteArray term = QStringLiteral("xterm-256color").toUtf8();
    if (libssh2_channel_request_pty_ex(channel_, term.constData(), static_cast<unsigned int>(term.size()),
                                       nullptr, 0, cols_, rows_, 0, 0)
        != 0) {
        libssh2_channel_free(channel_);
        channel_ = nullptr;
        connection_->mutex().unlock();
        throw SshError(QStringLiteral("申请伪终端失败: %1").arg(connection_->lastError()));
    }
    if (libssh2_channel_shell(channel_) != 0) {
        libssh2_channel_free(channel_);
        channel_ = nullptr;
        connection_->mutex().unlock();
        throw SshError(QStringLiteral("启动交互式 shell 失败: %1").arg(connection_->lastError()));
    }
    libssh2_session_set_blocking(session, 0);
    connection_->mutex().unlock();

    running_ = true;
    thread_ = std::thread([this] { run(); });
}

bool ShellSession::send(const QByteArray &data)
{
    if (data.isEmpty())
        return true;
    if (!running_ || !channel_)
        return false;
    std::lock_guard<std::mutex> guard(queueMutex_);
    pending_.push_back(data);
    return true;
}

void ShellSession::resize(int cols, int rows)
{
    cols = std::max(20, cols);
    rows = std::max(5, rows);
    std::lock_guard<std::mutex> guard(queueMutex_);
    pendingCols_ = cols;
    pendingRows_ = rows;
}

bool ShellSession::closed() const
{
    return closed_;
}

void ShellSession::stop()
{
    running_ = false;
    if (thread_.joinable())
        thread_.join();
    if (channel_) {
        libssh2_channel_close(channel_);
        libssh2_channel_free(channel_);
        channel_ = nullptr;
    }
    if (connection_) {
        connection_->close();
        connection_.reset();
    }
    closed_ = true;
}

bool ShellSession::flushWrites()
{
    std::deque<QByteArray> queue;
    {
        std::lock_guard<std::mutex> guard(queueMutex_);
        queue.swap(pending_);
    }
    for (const QByteArray &chunk : queue) {
        int offset = 0;
        while (offset < chunk.size()) {
            const ssize_t written = libssh2_channel_write(channel_, chunk.constData() + offset,
                                                          static_cast<size_t>(chunk.size() - offset));
            if (written > 0) {
                offset += static_cast<int>(written);
                continue;
            }
            if (written == LIBSSH2_ERROR_EAGAIN) {
                if (waitSocket(connection_->socket(), 50) < 0)
                    return false;
                continue;
            }
            return false;
        }
    }
    return true;
}

void ShellSession::applyResize()
{
    int cols = 0;
    int rows = 0;
    {
        std::lock_guard<std::mutex> guard(queueMutex_);
        cols = pendingCols_;
        rows = pendingRows_;
        pendingCols_ = 0;
        pendingRows_ = 0;
    }
    if (cols <= 0 || rows <= 0)
        return;
    if (cols == cols_ && rows == rows_)
        return;
    cols_ = cols;
    rows_ = rows;
    libssh2_channel_request_pty_size_ex(channel_, cols_, rows_, 0, 0);
}

void ShellSession::run()
{
    std::vector<char> buffer(65536);
    while (running_) {
        if (!flushWrites())
            break;
        applyResize();

        const int ready = waitSocket(connection_->socket(), 50);
        if (ready < 0)
            break;

        while (running_) {
            const ssize_t read = libssh2_channel_read(channel_, buffer.data(), buffer.size());
            if (read > 0) {
                if (onData)
                    onData(QByteArray(buffer.data(), static_cast<int>(read)));
                continue;
            }
            if (read == LIBSSH2_ERROR_EAGAIN)
                break;
            if (read == 0) {
                running_ = false;
                break;
            }
            running_ = false;
            break;
        }

        if (libssh2_channel_eof(channel_) == 1)
            break;
    }

    closed_ = true;
    running_ = false;
    if (channel_) {
        libssh2_channel_close(channel_);
        libssh2_channel_free(channel_);
        channel_ = nullptr;
    }
    if (onClosed)
        onClosed();
    QThread::msleep(0);
}

} // namespace ssh
