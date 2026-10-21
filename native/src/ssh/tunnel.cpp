#include "ssh/tunnel.h"

#include "core/log.h"
#include "core/paths.h"
#include "ssh/sshconnection.h"

#include <QElapsedTimer>
#include <QThread>

#include <winsock2.h>
#include <ws2tcpip.h>

#include <libssh2.h>

#include <vector>

namespace ssh {

namespace {

constexpr int kChunk = 65536;

int waitSocket(qintptr socket, int timeoutMs, bool forWrite)
{
    fd_set set;
    FD_ZERO(&set);
    FD_SET(static_cast<SOCKET>(socket), &set);
    timeval timeout{};
    timeout.tv_sec = timeoutMs / 1000;
    timeout.tv_usec = (timeoutMs % 1000) * 1000;
    return forWrite ? select(0, nullptr, &set, nullptr, &timeout)
                    : select(0, &set, nullptr, nullptr, &timeout);
}

bool channelWriteAll(LIBSSH2_CHANNEL *channel, qintptr socket, const char *data, size_t length)
{
    size_t offset = 0;
    while (offset < length) {
        const ssize_t written = libssh2_channel_write(channel, data + offset, length - offset);
        if (written > 0) {
            offset += static_cast<size_t>(written);
            continue;
        }
        if (written == LIBSSH2_ERROR_EAGAIN) {
            if (waitSocket(socket, 100, false) < 0)
                return false;
            continue;
        }
        return false;
    }
    return true;
}

bool socketWriteAll(qintptr socket, const char *data, size_t length)
{
    size_t offset = 0;
    while (offset < length) {
        const int written = send(static_cast<SOCKET>(socket), data + offset,
                                 static_cast<int>(length - offset), 0);
        if (written > 0) {
            offset += static_cast<size_t>(written);
            continue;
        }
        if (written == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK) {
            if (waitSocket(socket, 100, true) < 0)
                return false;
            continue;
        }
        return false;
    }
    return true;
}

} // namespace

std::shared_ptr<LocalTunnel> LocalTunnel::start(const core::Host &host, int localPort,
                                               const QString &remoteHost, int remotePort,
                                               int timeoutSeconds)
{
    WSADATA data;
    WSAStartup(MAKEWORD(2, 2), &data);

    SOCKET listener = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (listener == INVALID_SOCKET)
        throw SshError(QStringLiteral("无法创建本地监听套接字"));

    BOOL exclusive = TRUE;
    setsockopt(listener, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char *>(&exclusive),
               sizeof(exclusive));

    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<u_short>(localPort));
    if (bind(listener, reinterpret_cast<sockaddr *>(&address), sizeof(address)) == SOCKET_ERROR) {
        const int error = WSAGetLastError();
        closesocket(listener);
        throw SshError(QStringLiteral("本地端口 %1 无法监听（错误 %2）").arg(localPort).arg(error));
    }
    if (listen(listener, SOMAXCONN) == SOCKET_ERROR) {
        closesocket(listener);
        throw SshError(QStringLiteral("本地端口 %1 监听失败").arg(localPort));
    }

    int boundPort = localPort;
    int length = sizeof(address);
    if (getsockname(listener, reinterpret_cast<sockaddr *>(&address), &length) == 0)
        boundPort = ntohs(address.sin_port);

    auto tunnel = std::shared_ptr<LocalTunnel>(new LocalTunnel());
    tunnel->id = core::newId();
    tunnel->hostId = host.id;
    tunnel->hostName = host.display();
    tunnel->host_ = host;
    tunnel->remoteHost = remoteHost;
    tunnel->remotePort = remotePort;
    tunnel->localPort = boundPort;
    tunnel->timeoutSeconds_ = timeoutSeconds > 0 ? timeoutSeconds : 15;
    tunnel->startedAt = core::nowMs();
    tunnel->listener_ = static_cast<qintptr>(listener);
    tunnel->running_ = true;
    tunnel->acceptThread_ = std::thread([tunnel] { tunnel->acceptLoop(); });
    return tunnel;
}

LocalTunnel::~LocalTunnel()
{
    stop();
}

void LocalTunnel::stop()
{
    running_ = false;
    if (listener_ >= 0) {
        shutdown(static_cast<SOCKET>(listener_), SD_BOTH);
        closesocket(static_cast<SOCKET>(listener_));
        listener_ = -1;
    }
    if (acceptThread_.joinable())
        acceptThread_.join();
}

QJsonObject LocalTunnel::toJson() const
{
    QJsonObject object;
    object.insert(QStringLiteral("tunnel_id"), id);
    object.insert(QStringLiteral("host_id"), hostId);
    object.insert(QStringLiteral("host_name"), hostName);
    object.insert(QStringLiteral("local"), QStringLiteral("127.0.0.1:%1").arg(localPort));
    object.insert(QStringLiteral("remote"), QStringLiteral("%1:%2").arg(remoteHost).arg(remotePort));
    object.insert(QStringLiteral("local_port"), localPort);
    object.insert(QStringLiteral("remote_host"), remoteHost);
    object.insert(QStringLiteral("remote_port"), remotePort);
    object.insert(QStringLiteral("started_at"), core::isoFromMs(startedAt));
    object.insert(QStringLiteral("active"), active());
    return object;
}

void LocalTunnel::acceptLoop()
{
    while (running_) {
        const int ready = waitSocket(listener_, 200, false);
        if (ready <= 0)
            continue;
        sockaddr_in clientAddress{};
        int addressLength = sizeof(clientAddress);
        SOCKET client = accept(listener_, reinterpret_cast<sockaddr *>(&clientAddress), &addressLength);
        if (client == INVALID_SOCKET)
            continue;
        const qintptr clientHandle = static_cast<qintptr>(client);
        std::thread([this, clientHandle] {
            try {
                relayClient(clientHandle);
            } catch (const std::exception &error) {
                core::logWarning(QStringLiteral("端口转发连接中断: %1")
                                     .arg(QString::fromUtf8(error.what())));
            }
        }).detach();
    }
}

void LocalTunnel::relayClient(qintptr clientSocket)
{
    std::shared_ptr<SshConnection> connection;
    LIBSSH2_CHANNEL *channel = nullptr;
    const SOCKET client = static_cast<SOCKET>(clientSocket);

    u_long nonBlocking = 1;
    ioctlsocket(client, FIONBIO, &nonBlocking);

    auto cleanup = [&] {
        if (channel) {
            libssh2_channel_close(channel);
            libssh2_channel_free(channel);
            channel = nullptr;
        }
        if (connection) {
            connection->close();
            connection.reset();
        }
        closesocket(client);
    };

    try {
        connection = SshConnection::open(host_, timeoutSeconds_);
        LIBSSH2_SESSION *session = connection->session();
        libssh2_session_set_blocking(session, 0);

        const QByteArray remoteHostBytes = remoteHost.toUtf8();
        QElapsedTimer timer;
        timer.start();
        while (running_) {
            channel = libssh2_channel_direct_tcpip_ex(session, remoteHostBytes.constData(), remotePort,
                                                     "127.0.0.1", localPort);
            if (channel)
                break;
            if (libssh2_session_last_errno(session) != LIBSSH2_ERROR_EAGAIN)
                break;
            if (timer.elapsed() > 10000)
                break;
            waitSocket(connection->socket(), 100, false);
        }
        if (!channel) {
            core::logWarning(QStringLiteral("端口转发打开通道失败 %1:%2").arg(remoteHost).arg(remotePort));
            cleanup();
            return;
        }

        std::vector<char> buffer(kChunk);
        bool finished = false;
        while (running_ && !finished) {
            if (waitSocket(connection->socket(), 100, false) < 0)
                break;

            const int received = recv(client, buffer.data(), kChunk, 0);
            if (received == 0)
                break;
            if (received == SOCKET_ERROR) {
                if (WSAGetLastError() != WSAEWOULDBLOCK)
                    break;
            } else if (received > 0) {
                if (!channelWriteAll(channel, connection->socket(), buffer.data(),
                                     static_cast<size_t>(received)))
                    break;
            }

            while (true) {
                const ssize_t read = libssh2_channel_read(channel, buffer.data(), buffer.size());
                if (read > 0) {
                    if (!socketWriteAll(clientSocket, buffer.data(), static_cast<size_t>(read)))
                        finished = true;
                    continue;
                }
                if (read == LIBSSH2_ERROR_EAGAIN)
                    break;
                finished = true;
                break;
            }

            if (libssh2_channel_eof(channel) == 1)
                break;
            QThread::msleep(1);
        }
    } catch (const std::exception &error) {
        core::logInfo(QStringLiteral("端口转发连接结束: %1").arg(QString::fromUtf8(error.what())));
    }
    cleanup();
}

} // namespace ssh
